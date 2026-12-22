import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCommand, HELP_TEXT_IT } from '../site/js/speech/commands.js';
import { createEndpointer, resample, encodeWav } from '../site/js/speech/recorder.js';
import worker, { normalise } from '../worker/index.js';

test('commands', () => {
  const cases = {
    'inizia la lezione uno': ['start-lesson', 1], 'Lezione 2': ['start-lesson', 2], 'inizia la lezione 1.': ['start-lesson', 1],
    'terza lezione': ['start-lesson', 3], cinque: ['start-lesson', 5], inizia: ['start-lesson', 0],
    'ferma per favore': 'stop', fermo: 'stop', Pausa: 'stop', esci: 'exit', 'chiudi la lezione': 'exit',
    ripeti: 'repeat', prossima: 'next', avanti: 'next', riprendi: 'next', indietro: 'previous',
    'prossima lezione': 'next-lesson', 'lezione successiva': 'next-lesson', 'lezione precedente': 'previous-lesson',
    'più lento': 'slower', 'velocità normale': 'normal', pronuncia: 'practice', aiuto: 'help',
    conferma: null, talento: null, 'eki wa doko': null, prima: null, '': null,
  };
  for (const [said, want] of Object.entries(cases)) {
    const cmd = parseCommand(said);
    const [intent, arg] = Array.isArray(want) ? want : [want];
    assert.equal(cmd?.intent ?? null, intent, said);
    assert.equal(cmd?.arg, arg, said);
  }
});

test('every command named in the help text is understood', () => {
  for (const c of HELP_TEXT_IT.replace(/^Puoi dire: |\.$/g, '').split(/, (?:oppure )?/)) assert.ok(parseCommand(c), c);
});

test('endpointer stops on silence, also with road noise', () => {
  const run = (levels) => { const e = createEndpointer(); for (let i = 0; i < levels.length; i++) { const r = e(levels[i], 85); if (r) return [r, Math.round(i * 85)]; } return null; };
  const rep = (v, n) => Array(n).fill(v);
  for (const noise of [0.001, 0.02]) {
    const [why, at] = run([...rep(noise, 12), ...rep(0.15, 18), ...rep(noise, 100)]);
    assert.equal(why, 'speech-end');
    assert.ok(at > 2550 && at < 4200, `stopped at ${at}`);
  }
  assert.equal(run([...rep(0.001, 10), ...rep(0.15, 8), ...rep(0.001, 8), ...rep(0.15, 8), ...rep(0.001, 40)])[0], 'speech-end');
  assert.equal(run(rep(0.02, 200))[0], 'no-speech');
  assert.equal(run([0.001, ...rep(0.2, 200)])[0], 'max');
});

test('resample keeps speech, removes what would alias', () => {
  const tone = (hz) => Float32Array.from({ length: 48000 }, (_, i) => Math.sin((2 * Math.PI * hz * i) / 48000));
  const rms = (a) => Math.sqrt(a.slice(500, -500).reduce((s, x) => s + x * x, 0) / (a.length - 1000));
  const low = resample(tone(1000), 48000);
  assert.equal(low.length, 16000);
  assert.ok(Math.abs(rms(low) - Math.SQRT1_2) < 0.01, `1 kHz ${rms(low)}`);
  assert.ok(rms(resample(tone(11000), 48000)) < 0.01);
});

test('wav header', () => {
  const v = new DataView(encodeWav(new Float32Array([0, 1, -1])));
  assert.equal(v.byteLength, 50);
  assert.equal(v.getUint32(24, true), 16000);
  assert.equal(v.getInt16(46, true), 32767);
});

const env = { AZURE_SPEECH_KEY: 'k', AZURE_SPEECH_REGION: 'italynorth', ACCESS_CODE: 'codice è' };
const call = (init = {}, e = env, q = '?text=%E3%81%AF%E3%81%84') => worker.fetch(new Request(`https://x/assess${q}`, init), e);
const post = (body, code = env.ACCESS_CODE) => ({ method: 'POST', body, headers: { 'X-Access-Code': encodeURIComponent(code) } });
const wav = encodeWav(new Float32Array(1600));

test('worker refuses bad requests without calling Azure', async (t) => {
  const f = t.mock.method(globalThis, 'fetch', () => { throw new Error('must not be called'); });
  assert.deepEqual(await (await call()).json(), { enabled: false });
  assert.deepEqual(await (await call({ headers: post('').headers })).json(), { enabled: true });
  assert.equal((await call(post(wav), {})).status, 503);
  assert.equal((await call(post(wav, 'no'))).status, 401);
  assert.equal((await call(post(wav), env, '')).status, 400);
  assert.equal((await call(post('ciao'))).status, 400);
  assert.equal((await call(post(new ArrayBuffer(800_000)))).status, 413);
  assert.equal((await worker.fetch(new Request('https://x/altro'), env)).status, 404);
  assert.equal(f.mock.callCount(), 0);
});

test('worker calls Azure as documented and hides its errors', async (t) => {
  let sent;
  t.mock.method(globalThis, 'fetch', async (url, init) => { sent = { url, init }; return Response.json({ RecognitionStatus: 'Success', NBest: [{ PronScore: 91.6, Words: [] }] }); });
  assert.equal((await (await call(post(wav))).json()).score, 92);
  assert.match(sent.url, /^https:\/\/italynorth\.stt\.speech\.microsoft\.com\/.*language=ja-JP&format=detailed$/);
  const params = JSON.parse(Buffer.from(sent.init.headers['Pronunciation-Assessment'], 'base64').toString());
  assert.equal(params.ReferenceText, 'はい');
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async () => new Response('secret detail', { status: 401 }));
  const res = await call(post(wav));
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: 'chiave Azure rifiutata' });
});

test('both documented Azure shapes', () => {
  const flat = { RecognitionStatus: 'Success', NBest: [{ PronScore: 70, Words: [{ Word: '駅', AccuracyScore: 40, ErrorType: 'Mispronunciation' }] }] };
  const nested = { RecognitionStatus: 'Success', NBest: [{ PronunciationAssessment: { PronScore: 70 }, Words: [{ Word: '駅', PronunciationAssessment: { AccuracyScore: 40, ErrorType: 'Mispronunciation' } }] }] };
  assert.deepEqual(normalise(flat), normalise(nested));
  assert.deepEqual(normalise({ RecognitionStatus: 'NoMatch' }), { status: 'NoMatch', words: [] });
});

test('lesson files', () => {
  const read = (f) => JSON.parse(readFileSync(new URL(`../site/lessons/${f}.json`, import.meta.url)));
  for (const id of read('index')) {
    const l = read(id);
    assert.equal(l.id, id);
    for (const i of l.items) {
      for (const k of ['ja', 'romaji', 'it', 'expected_ja']) assert.ok(i[k], `${id} ${i.ja} ${k}`);
      assert.doesNotMatch(i.expected_ja, /[。？！?!]$/);
      assert.ok(i.source.license && i.source.url);
    }
  }
});
