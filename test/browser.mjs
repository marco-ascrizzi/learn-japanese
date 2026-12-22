// End-to-end in real Chromium, against `wrangler dev` and a fake Whisper.
// Speech synthesis/recognition are scripted (no engine in headless Chromium);
// microphone capture, WAV encoding, the Worker and the page are the real ones.
//   npm run test:browser [-- screenshots-folder]      CHROMIUM=/path/to/chrome
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { encodeWav } from '../site/js/speech/recorder.js';

const shots = process.argv[2];
const cache = join(homedir(), '.cache/ms-playwright');
const executablePath = process.env.CHROMIUM ?? readdirSync(cache).filter((d) => d.startsWith('chromium-'))
  .map((d) => join(cache, d, 'chrome-linux/chrome')).find(existsSync);

// Fake microphone: 1 s quiet, 1.4 s "voice", then quiet.
const tmp = mkdtempSync(join(tmpdir(), 'lj-'));
const mic = join(tmp, 'mic.wav');
writeFileSync(mic, Buffer.from(encodeWav(Float32Array.from({ length: 48000 * 12 }, (_, i) => {
  const t = i / 48000;
  return t > 1 && t < 2.4 ? 0.4 * Math.sin(2 * Math.PI * 220 * t) : 0.001 * Math.sin(i);
}), 48000)));

const PORT = 8791;
const BASE = `http://localhost:${PORT}`;
const server = spawn('npx', ['wrangler', 'dev', '-c', 'test/wrangler.jsonc', '--port', PORT, '--inspector-port', '0'], { detached: true, stdio: 'ignore' });
const cleanup = () => { rmSync(tmp, { recursive: true, force: true }); try { process.kill(-server.pid); } catch { /* gone */ } };
process.on('exit', cleanup);
for (let i = 0; ; i++) {
  if (await fetch(BASE).then((r) => r.ok, () => false)) break;
  if (i > 60) throw new Error('wrangler dev did not start');
  await new Promise((r) => setTimeout(r, 500));
}

const browser = await chromium.launch({ executablePath, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
  `--use-file-for-fake-audio-capture=${mic}%noloop`, '--autoplay-policy=no-user-gesture-required'] });

let failures = 0;
const check = (name, ok, extra = '') => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` → ${JSON.stringify(extra)}`}`); };

/** A page with scripted speech. window.hear = queue of what the user will say. */
async function open({ path = '/', speech = true, storage, size = { width: 390, height: 844 } } = {}) {
  const ctx = await browser.newContext({ viewport: size, deviceScaleFactor: 2, isMobile: true, hasTouch: true, permissions: ['microphone'] });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  await page.addInitScript(({ speech, storage }) => {
    if (storage && !localStorage.getItem('learn_japanese.progress')) localStorage.setItem('learn_japanese.progress', JSON.stringify(storage));
    Object.assign(window, { spoken: [], hear: [], micStarts: 0, speakMs: 40 });
    window.SpeechSynthesisUtterance = class extends EventTarget { constructor(t) { super(); this.text = t; } };
    const synth = Object.assign(new EventTarget(), { getVoices: () => [{ lang: 'ja-JP' }, { lang: 'it-IT' }], cancel() {},
      speak(u) { if (!u.text) return; spoken.push(u.text); setTimeout(() => u.dispatchEvent(new Event('end')), speakMs); } });
    Object.defineProperty(window, 'speechSynthesis', { value: synth });
    const SR = speech && class {
      start() { micStarts++; setTimeout(() => { this.onstart?.(); this.wait(); }, 5); }
      wait() { this.t = setInterval(() => { if (!hear.length) return; clearInterval(this.t); const transcript = hear.shift();
        if (transcript) this.onresult?.({ results: [Object.assign([{ transcript }], { isFinal: true })] }); this.onend?.(); }, 10); }
      stop() { clearInterval(this.t); setTimeout(() => this.onend?.(), 5); }
      abort() { this.stop(); }
    };
    window.SpeechRecognition = SR || undefined; window.webkitSpeechRecognition = SR || undefined;
  }, { speech, storage });
  await page.goto(BASE + path);
  await page.evaluate(async () => { Object.assign((await import('/js/state-machine.js')).timing, { guard: 30, relisten: 10, notice: 40, transcript: 60, listen: 400 }); });
  await page.waitForSelector('.lesson');
  page.ja = () => page.textContent('#item-ja');
  page.status = () => page.textContent('#status-text');
  page.until = (fn, arg) => page.waitForFunction(fn, arg, { timeout: 9000 }).then(() => true, () => false);
  page.listening = () => page.until(() => document.body.dataset.phase === 'listening');
  page.say = async (text) => { await page.listening(); await page.evaluate((t) => hear.push(t), text); };
  page.shot = async (name) => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`) }); };
  return page;
}

const scenarios = {
  async voice() {
    const p = await open();
    await p.shot('home');
    await p.click('#btn-voice');
    await p.say('inizia la lezione 2');
    check('home voice command opens lesson 2', await p.until(() => document.querySelector('#lesson-title').textContent === 'Indicazioni stradali'));
    await p.listening(); await p.shot('lesson-listening');
    const said = await p.evaluate(() => spoken);
    check('Italian first, then Japanese', said.join('|') === "Dov'è la stazione?|駅はどこですか。", said);
    await p.say('eki wa doko');
    await p.waitForTimeout(250);
    check('repeating in Japanese keeps listening without re-reading', (await p.evaluate(() => spoken.length)) === 2, await p.evaluate(() => spoken));
    await p.say('avanti');
    check('«avanti» moves on', await p.until(() => document.querySelector('#lesson-count').textContent === '2 di 9'));
    await p.say('più lento');
    check('«più lento» updates its button', await p.until(() => document.querySelector('#btn-slow').ariaPressed === 'true'));
    await p.say('lezione successiva');
    check('«lezione successiva»', await p.until(() => document.querySelector('#lesson-title').textContent === 'Bar e ristorante'));
    await p.say('ferma');
    check('«ferma» pauses', await p.until(() => !document.body.hasAttribute('data-playing')));
    const n = await p.evaluate(() => micStarts);
    await p.waitForTimeout(1000); // watchdog is 400 ms here
    check('mic stays off after «ferma»', (await p.evaluate(() => micStarts)) === n);
    await p.click('#btn-play'); await p.say('esci');
    check('«esci» goes home', await p.until(() => document.body.dataset.screen === 'home'));
    check('no page errors', !p.errors.length, p.errors);
  },
  async buttons() {
    const p = await open();
    await p.evaluate(() => { speakMs = 400; });
    await p.click('.lesson >> nth=0');
    await p.waitForTimeout(100);
    await p.click('#btn-next');
    check('next while speaking reads the new phrase', await p.until(() => spoken.includes('こんにちは！')), await p.evaluate(() => spoken));
    check('and the loop goes on listening', await p.listening());
    await p.click('#btn-play');
    const n = await p.evaluate(() => micStarts);
    await p.click('#btn-next');
    check('next while paused reads once', await p.until(() => spoken.includes('はじめまして。')));
    await p.waitForTimeout(800);
    check('and leaves the mic off', (await p.evaluate(() => micStarts)) === n);
    for (let i = 0; i < 6; i++) await p.click('#btn-next');
    check('end of lesson screen', await p.isVisible('#done'));
    await p.waitForTimeout(100); await p.shot('done');
    await p.click('#btn-next-lesson');
    check('goes to the next lesson', (await p.textContent('#lesson-title')) === 'Indicazioni stradali');
    await p.click('#btn-next'); await p.click('#btn-back');
    check('progress and resume on home', (await p.textContent('#lesson-list')).includes('fatta') && await p.isVisible('#btn-resume'));
    await p.shot('home-progress');
    await p.reload(); await p.waitForSelector('.lesson');
    await p.click('#btn-resume');
    check('resume opens the right phrase', (await p.textContent('#lesson-count')) === '2 di 9');
    await p.click('#btn-back'); await p.click('#btn-about'); await p.shot('sources');
    await p.click('#btn-back');
    check('sources screen has a way back', await p.isVisible('#screen-home'));
    check('no page errors', !p.errors.length, p.errors);
  },
  async grading() {
    const p = await open({ path: '/#codice=prova' });
    check('access code leaves the address bar', !p.url().includes('codice'));
    await p.click('.lesson >> nth=1'); await p.listening();
    await p.click('#btn-practice');
    check('asks to repeat', await p.until(() => document.querySelector('#status-text').textContent === 'ora ripeti tu'));
    check('grading shows the verdict and what was heard', await p.until(() => !document.querySelector('#feedback').hidden), await p.status());
    await p.shot('feedback');
    check('verdict «Quasi»', (await p.textContent('#verdict')) === 'Quasi', await p.textContent('#feedback'));
    check('heard sounds under the word', (await p.textContent('#words')).includes('«dezuka»'), await p.textContent('#words'));
    const call = (await fetch(`${BASE}/_calls`).then((r) => r.json())).at(-1);
    const wav = Buffer.from(call?.audio ?? '', 'base64');
    const sec = (wav.length - 44) / 32000;
    check('Whisper got 16 kHz WAV with the voice', wav.length > 44 && wav.readUInt32LE(24) === 16000 && sec > 1.5 && sec < 6, sec);
    check('weak word is spoken again', await p.until(() => spoken.includes('どこ')), await p.evaluate(() => spoken));
// The fake microphone is one file played once: reopen it for the second attempt.
    check('after «Quasi» records again', await p.until(() => document.querySelector('#status-text').textContent === 'ora ripeti tu'), await p.status());
    check('without reading the phrase again', (await p.evaluate(() => spoken.filter((s) => s === '駅はどこですか。').length)) === 2, await p.evaluate(() => spoken));
    check('second attempt is good: moves on by itself', await p.until(() => document.querySelector('#lesson-count').textContent === '2 di 9'), await p.status());
    check('says so', (await p.evaluate(() => spoken)).includes('Capito bene.'));
    check('and reads the next phrase', await p.until(() => spoken.includes('バス停はどこにありますか。')));
    check('no page errors', !p.errors.length, p.errors);
  },
  async playback() {
    const p = await open({ storage: { practice: true } });
    await p.click('.lesson >> nth=0');
    check('without the access code plays the voice back', await p.until(() => document.querySelector('#status-text').textContent === 'riascoltati'), await p.status());
    check('then listens for commands', await p.listening());
    check('no page errors', !p.errors.length, p.errors);
  },
  async silenceWhileRecording() {
    const p = await open({ storage: { practice: true } });
    await p.evaluate(() => {
      navigator.mediaDevices.getUserMedia = async () => new AudioContext().createMediaStreamDestination().stream;
      window.seen = []; new MutationObserver(() => seen.push(document.querySelector('#status-text').textContent))
        .observe(document.querySelector('#status-text'), { childList: true });
    });
    await p.click('.lesson >> nth=0');
    check('silence is noticed', await p.until(() => seen.includes('non ti ho sentito')), await p.evaluate(() => seen));
    check('then it records again', await p.until(() => seen.filter((s) => s === 'ora ripeti tu').length === 2), await p.evaluate(() => seen));
    check('instead of taking the phrase for a command', !(await p.evaluate(() => seen)).includes('ti ascolto'));
    check('no page errors', !p.errors.length, p.errors);
  },
  async commandWhileRecording() {
    const p = await open({ storage: { practice: true } });
    const recording = () => p.until(() => document.querySelector('#status-text').textContent === 'ora ripeti tu');
    await p.evaluate(() => { window.seen = []; new MutationObserver(() => seen.push(document.querySelector('#status-text').textContent))
      .observe(document.querySelector('#status-text'), { childList: true }); });
    await p.click('.lesson >> nth=0');
    await recording(); await p.evaluate(() => hear.push('avanti'));
    check('«avanti» while recording moves on', await p.until(() => document.querySelector('#lesson-count').textContent === '2 di 8'));
    check('and is not played back', !(await p.evaluate(() => seen)).includes('riascoltati'));
    await recording(); await p.evaluate(() => hear.push('più lento'));
    check('«più lento» while recording', await p.until(() => document.querySelector('#btn-slow').ariaPressed === 'true'));
    await recording(); await p.evaluate(() => hear.push('sei'));
    check('a misheard number is not a command', await p.until(() => seen.includes('riascoltati')), await p.evaluate(() => seen));
    check('and the lesson stays', (await p.textContent('#lesson-count')) === '2 di 8');
    await p.listening(); await p.click('#btn-play'); // pause, then one phrase by button
    await p.click('#btn-repeat'); await recording(); await p.evaluate(() => hear.push('ferma'));
    check('«ferma» while recording pauses', await p.until(() => document.querySelector('#status-text').textContent.startsWith('in pausa')));
    check('no page errors', !p.errors.length, p.errors);
  },
  async degraded() {
    const p = await open({ speech: false, storage: { lessonId: '01-saluti', itemIndex: 3 } });
    check('progress saved by the old version is kept', (await p.textContent('#btn-resume')).includes('frase 4'));
    await p.click('.lesson >> nth=0');
    check('no speech recognition: reads once, points to buttons', await p.until(() => document.querySelector('#status-text').textContent.includes('usa i pulsanti')));
    check('phrase read once', (await p.evaluate(() => spoken.length)) === 2);
    const q = await open();
    await q.click('.lesson >> nth=0');
    check('silence ends in pause, not in a hang', await q.until(() => document.querySelector('#status-text').textContent.startsWith('non ti sento')));
    for (const [name, size] of [['small', { width: 320, height: 568 }], ['landscape', { width: 844, height: 390 }]]) {
      const s = await open({ size });
      await s.click('.lesson >> nth=1'); await s.click('#btn-next'); await s.click('#btn-next'); await s.click('#btn-play'); await s.shot(name);
      check(`${name}: nothing overflows sideways`, await s.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      check(`${name}: main button is on screen`, await s.evaluate(() => document.querySelector('#btn-play').getBoundingClientRect().bottom <= innerHeight));
    }
  },
};
await Promise.all(Object.entries(scenarios).map(([name, run]) =>
  run().catch((e) => check(`${name} completed`, false, e.message.slice(0, 300)))));
await browser.close();
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
