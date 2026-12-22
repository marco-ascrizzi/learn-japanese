// audio.js — one shared AudioContext: listen chime, mic capture, playback.
// iOS creates contexts "suspended" (measured: logs/iphone-capture-probe.json),
// so unlockAudio() must be called inside a tap.

let ctx = null;

export function getAudioContext() {
  const Ctx = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  if (!Ctx) return null;
  if (!ctx || ctx.state === 'closed') ctx = new Ctx();
  return ctx;
}

export function unlockAudio() {
  const c = getAudioContext();
  if (c && c.state !== 'running') c.resume?.().catch(() => {});
}

/** Two short notes (E5 → A5): "you can talk now". Never a hard dependency. */
export function playChime() {
  try {
    const c = getAudioContext();
    if (!c) return;
    unlockAudio();
    const t0 = c.currentTime;
    [659.25, 880].forEach((freq, i) => {
      const t = t0 + i * 0.1;
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.25, t + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
      osc.connect(gain).connect(c.destination);
      osc.start(t);
      osc.stop(t + 0.1);
    });
  } catch (e) {
    console.warn('[audio] chime not played:', e);
  }
}

let player = null;

export function stopPlayback() {
  try { player?.stop(); } catch { /* already stopped */ }
  player = null;
}

/** Play mono Float32 samples; resolves when finished (or after a safety timeout). */
export function playSamples(samples, sampleRate) {
  stopPlayback();
  const c = getAudioContext();
  if (!c || !samples.length) return Promise.resolve();
  unlockAudio();
  return new Promise((resolve) => {
    const buf = c.createBuffer(1, samples.length, sampleRate);
    buf.getChannelData(0).set(samples);
    const src = c.createBufferSource();
    src.buffer = buf;
    src.connect(c.destination);
    const timer = setTimeout(resolve, buf.duration * 1000 + 1500);
    src.onended = () => { clearTimeout(timer); resolve(); };
    player = src;
    src.start();
  });
}
