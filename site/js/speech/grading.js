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

/** Grade a WAV against the expected text → { status, score, words[] }. */
export async function assess(wav, text) {
  const res = await fetch(`/assess?text=${encodeURIComponent(text)}`, {
    method: 'POST',
    headers: { ...headers(), 'Content-Type': 'audio/wav' },
    body: wav,
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

/** Agreed thresholds: ≥ 85 good, 60–84 fair, below 60 to repeat. */
export const grade = (score) => (score >= 85 ? 'good' : score >= 60 ? 'fair' : 'bad');
