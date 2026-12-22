// recognition.js against engines that misbehave the way iOS Safari does.
import test from 'node:test';
import assert from 'node:assert/strict';

let script = [];
let starts = 0;
globalThis.window = { SpeechRecognition: class {
  start() { starts++; this.play = script.shift() ?? (() => {}); setTimeout(() => this.play(this), 2); }
  stop() { setTimeout(() => this.onend?.(), 2); }
  abort() { setTimeout(() => this.onend?.(), 2); }
} };
console.warn = () => {};
const rec = await import('../site/js/speech/recognition.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (text, isFinal) => ({ results: [Object.assign([{ transcript: text }], { isFinal })] });

async function listen(steps, wait = 200) {
  script = steps; starts = 0;
  const got = [];
  const log = (n) => (v) => got.push(v === undefined ? n : `${n}:${v}`);
  rec.startRecognition({ onResult: log('result'), onNomatch: log('nomatch'), onError: log('error'), onGiveUp: log('giveup') }, { timeoutMs: 40 });
  await sleep(wait);
  return got;
}

test('final result', async () => assert.deepEqual(await listen([(r) => { r.onstart(); r.onresult(say('avanti', true)); r.onend(); }]), ['result:avanti']));
test('end without a result closes the turn', async () => assert.deepEqual(await listen([(r) => { r.onstart(); r.onend(); }]), ['nomatch']));
test('end after interim text uses it', async () => assert.deepEqual(await listen([(r) => { r.onstart(); r.onresult(say('ripeti', false)); r.onend(); }]), ['result:ripeti']));
test('silent user: one nomatch, no restart', async () => { assert.deepEqual(await listen([(r) => r.onstart()]), ['nomatch']); assert.equal(starts, 1); });
test('dead engine: one restart, then give up', async () => { assert.deepEqual(await listen([]), ['giveup']); assert.equal(starts, 2); });
test('microphone refused', async () => assert.deepEqual(await listen([(r) => { r.onerror({ error: 'not-allowed' }); r.onend(); }]), ['error:not-allowed']));

test('after abort the mic never comes back and no handler runs', async () => {
  const wait = listen([(r) => r.onstart()], 150);
  await sleep(10);
  rec.abortRecognition();
  assert.deepEqual(await wait, []);
  assert.equal(starts, 1);
});

test('late events of a replaced session do not touch the new one', async () => {
  let old;
  script = [(r) => { old = r; r.onstart(); }];
  rec.startRecognition({ onNomatch: () => assert.fail('old turn') }, { timeoutMs: 40 });
  await sleep(10);
  const wait = listen([(r) => { r.onstart(); old.onend(); r.onresult(say('ferma', true)); r.onend(); }]);
  assert.deepEqual(await wait, ['result:ferma']);
});

test('stopRecognition waits for the engine to release the mic', async () => {
  let ended = false;
  await listen([(r) => { r.onresult(say('avanti', true)); r.stop = () => setTimeout(() => { ended = true; r.onend(); }, 30); }], 20);
  assert.equal(await rec.stopRecognition(), 'end');
  assert.ok(ended);
});
