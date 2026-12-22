// worker/index.js — /assess: the only place that knows the Azure key.
//
//   GET  /assess            → { enabled }  (configured AND access code accepted)
//   POST /assess?text=…     body: WAV PCM 16 kHz mono → normalised scores
//
// Secrets (npx wrangler secret put NAME):
//   AZURE_SPEECH_KEY, AZURE_SPEECH_REGION (e.g. "italynorth"), ACCESS_CODE
//   AZURE_SPEECH_ENDPOINT is optional and replaces the regional URL.
// Azure contract: https://learn.microsoft.com/azure/ai-services/speech-service/rest-speech-to-text-short

const MAX_BYTES = 700_000; // ~20 s of 16 kHz 16-bit mono; the client stops at 10 s

const json = (data, status = 200) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

const endpoint = (env) =>
  env.AZURE_SPEECH_ENDPOINT ||
  `https://${env.AZURE_SPEECH_REGION}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=ja-JP&format=detailed`;

const configured = (env) =>
  !!(env.AZURE_SPEECH_KEY && env.ACCESS_CODE && (env.AZURE_SPEECH_REGION || env.AZURE_SPEECH_ENDPOINT));

const utf8ToBase64 = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

function codeAccepted(request, env) {
  try { return decodeURIComponent(request.headers.get('X-Access-Code') ?? '') === env.ACCESS_CODE; }
  catch { return false; }
}

/** Microsoft documents two shapes (flat, or nested PronunciationAssessment): accept both. */
export function normalise(azure) {
  const best = azure.NBest?.[0];
  if (azure.RecognitionStatus !== 'Success' || !best) {
    return { status: azure.RecognitionStatus ?? 'Error', words: [] };
  }
  const of = (o) => ({ ...o, ...o.PronunciationAssessment });
  const total = of(best);
  return {
    status: 'Success',
    score: Math.round(total.PronScore ?? total.AccuracyScore ?? 0),
    heard: best.Display ?? '',
    words: (best.Words ?? []).map(of).map((w) => ({
      word: w.Word, score: Math.round(w.AccuracyScore ?? 0), error: w.ErrorType ?? 'None',
    })),
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/assess') return new Response('Not found', { status: 404 });

    if (request.method === 'GET') return json({ enabled: configured(env) && codeAccepted(request, env) });
    if (request.method !== 'POST') return json({ error: 'metodo non ammesso' }, 405);
    if (!configured(env)) return json({ error: 'valutazione non configurata' }, 503);
    if (!codeAccepted(request, env)) return json({ error: 'codice di accesso errato' }, 401);

    const text = (url.searchParams.get('text') ?? '').trim();
    if (!text || text.length > 200) return json({ error: 'testo mancante o troppo lungo' }, 400);
    if (Number(request.headers.get('Content-Length')) > MAX_BYTES) return json({ error: 'audio troppo lungo' }, 413);
    const wav = await request.arrayBuffer();
    if (wav.byteLength > MAX_BYTES) return json({ error: 'audio troppo lungo' }, 413);
    if (wav.byteLength <= 44 || new TextDecoder().decode(wav.slice(0, 4)) !== 'RIFF') {
      return json({ error: 'audio non valido' }, 400);
    }

    let res;
    try {
      res = await fetch(endpoint(env), {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': env.AZURE_SPEECH_KEY,
          'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000',
          Accept: 'application/json',
          'Pronunciation-Assessment': utf8ToBase64(JSON.stringify({
            ReferenceText: text, GradingSystem: 'HundredMark', Granularity: 'Word',
            Dimension: 'Comprehensive', EnableMiscue: true,
          })),
        },
        body: wav,
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      return json({ error: 'Azure non risponde' }, 504);
    }
    if (!res.ok) {
      console.error('azure', res.status, (await res.text()).slice(0, 300));
      const why = { 401: 'chiave Azure rifiutata', 403: 'chiave o quota Azure', 429: 'troppe richieste o quota Azure finita' };
      return json({ error: why[res.status] ?? `errore Azure ${res.status}` }, 502);
    }
    return json(normalise(await res.json()));
  },
};
