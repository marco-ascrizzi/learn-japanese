// worker/index.js — /assess: did Whisper understand the phrase?
//
//   GET  /assess             → { enabled }  (AI available AND access code accepted)
//   POST /assess?words=…     body: WAV PCM 16 kHz mono → { heard, score, words }
//
// Runs on Workers AI (binding "AI"): 10,000 free neurons a day; on the Workers
// Free plan anything above that is refused, never charged.
// Secret (npx wrangler secret put ACCESS_CODE): keeps strangers off that quota.

import { scorePhrase } from './score.js';

const MODEL = '@cf/openai/whisper-large-v3-turbo';
const MAX_BYTES = 700_000; // ~20 s of 16 kHz 16-bit mono; the client stops at 10 s

// An unrelated sentence in spaced hiragana: Whisper imitates its style, so the
// transcript shows sounds rather than kanji. Never put the expected phrase here:
// Whisper would "hear" it whatever the user said.
const STYLE = 'きょうは、ともだちと いっしょに ほんを よみました。それから、ごはんを たべました。';

const json = (data, status = 200) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

const configured = (env) => !!(env.AI && env.ACCESS_CODE);

function codeAccepted(request, env) {
  try { return decodeURIComponent(request.headers.get('X-Access-Code') ?? '') === env.ACCESS_CODE; }
  catch { return false; }
}

function base64(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/assess') return new Response('Not found', { status: 404 });

    if (request.method === 'GET') return json({ enabled: configured(env) && codeAccepted(request, env) });
    if (request.method !== 'POST') return json({ error: 'metodo non ammesso' }, 405);
    if (!configured(env)) return json({ error: 'valutazione non configurata' }, 503);
    if (!codeAccepted(request, env)) return json({ error: 'codice di accesso errato' }, 401);

    const words = (url.searchParams.get('words') ?? '').trim();
    if (!words || words.length > 200) return json({ error: 'testo mancante o troppo lungo' }, 400);
    if (Number(request.headers.get('Content-Length')) > MAX_BYTES) return json({ error: 'audio troppo lungo' }, 413);
    const wav = new Uint8Array(await request.arrayBuffer());
    if (wav.length > MAX_BYTES) return json({ error: 'audio troppo lungo' }, 413);
    if (wav.length <= 44 || new TextDecoder().decode(wav.subarray(0, 4)) !== 'RIFF') {
      return json({ error: 'audio non valido' }, 400);
    }

    let heard;
    try {
      const result = await env.AI.run(MODEL, {
        audio: base64(wav), task: 'transcribe', language: 'ja', initial_prompt: STYLE, condition_on_previous_text: false,
      });
      heard = (result.text ?? '').trim();
    } catch (err) {
      console.error('whisper', String(err).slice(0, 300));
      const quota = /neurons|allocation|3036|4006/i.test(String(err));
      return json({ error: quota ? 'valutazioni gratuite di oggi finite' : 'Whisper non risponde' }, quota ? 429 : 502);
    }
    return json({ heard, ...scorePhrase(words, heard) });
  },
};
