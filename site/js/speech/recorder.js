// speech/recorder.js — records one spoken answer and stops by itself on silence.
//
// Capture = getUserMedia + ScriptProcessorNode: deprecated, but it is the path
// that was measured working on the target iPhone (logs/iphone-capture-probe.json).
// The end of the answer is found from the audio level, so no Web Speech session
// has to share the microphone. Output: 16 kHz mono, the format Azure accepts.

import { getAudioContext } from '../audio.js';

export const TARGET_RATE = 16000;
const SETTLE_MS = 300; // ignore the start: chime tail and mic switching on

/** Feed level (RMS) blocks; returns null, 'speech-end', 'no-speech' or 'max'. */
export function createEndpointer({ silenceMs = 1200, noSpeechMs = 6000, maxMs = 10000 } = {}) {
  let floor = null;
  let elapsed = 0;
  let voiced = 0;
  let quiet = 0;
  let speaking = false;
  return (rms, ms) => {
    elapsed += ms;
    if (floor === null) floor = Math.min(rms, 0.03);
    // Follow drops quickly and rises slowly, so speech does not raise the floor.
    floor = rms < floor ? floor * 0.7 + rms * 0.3 : floor * (1 + ms * 0.0002);
    const loud = rms > Math.max(0.01, floor * 2.5);
    if (loud) { voiced += ms; quiet = 0; } else { quiet += ms; if (!speaking) voiced = 0; }
    if (voiced >= 120) speaking = true;
    if (speaking && quiet >= silenceMs) return 'speech-end';
    if (elapsed >= maxMs) return speaking ? 'max' : 'no-speech';
    if (!speaking && elapsed >= noSpeechMs) return 'no-speech';
    return null;
  };
}

/** Resample with a windowed-sinc low-pass (plain decimation would alias). */
export function resample(input, from, to = TARGET_RATE) {
  if (from === to) return Float32Array.from(input);
  const ratio = from / to;
  const cutoff = 0.45 * Math.min(1, 1 / ratio) * 2; // relative to input Nyquist
  const half = Math.ceil(12 * Math.max(1, ratio));
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const center = i * ratio;
    const first = Math.ceil(center - half);
    let sum = 0;
    let weight = 0;
    for (let j = first; j <= center + half; j++) {
      const x = j - center;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * cutoff * x) / (Math.PI * cutoff * x);
      const w = sinc * (0.5 + 0.5 * Math.cos((Math.PI * x) / half));
      weight += w;
      if (j >= 0 && j < input.length) sum += input[j] * w;
    }
    out[i] = sum / weight;
  }
  return out;
}

/** 16-bit PCM mono WAV. */
export function encodeWav(samples, rate = TARGET_RATE) {
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const text = (at, s) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, samples.length * 2, true);
  samples.forEach((s, i) => view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 32767, true));
  return view.buffer;
}

export const isRecorderAvailable = () => !!globalThis.navigator?.mediaDevices?.getUserMedia;

/**
 * Record one answer. Resolves { reason, samples } with samples at 16 kHz.
 * reason: 'speech-end' | 'max' | 'no-speech' | 'aborted' | 'dead' (no audio came).
 * Rejects if the microphone is refused.
 */
export async function recordAnswer({ onReady, signal, limits } = {}) {
  const ctx = getAudioContext();
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const release = () => stream.getTracks().forEach((t) => t.stop());
  if (signal?.aborted || !ctx) { release(); return { reason: 'aborted', samples: new Float32Array(0) }; }
  if (ctx.state !== 'running') await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 1000))]);

  const source = ctx.createMediaStreamSource(stream);
  const node = ctx.createScriptProcessor(4096, 1, 1);
  const blocks = [];
  const endpoint = createEndpointer(limits);
  onReady?.();

  const reason = await new Promise((resolve) => {
    let skipped = 0;
    let alive = setTimeout(() => resolve('dead'), 3000);
    node.onaudioprocess = (e) => {
      clearTimeout(alive);
      alive = setTimeout(() => resolve('dead'), 3000);
      const data = e.inputBuffer.getChannelData(0);
      const ms = (data.length / ctx.sampleRate) * 1000;
      if (skipped < SETTLE_MS) { skipped += ms; return; }
      blocks.push(Float32Array.from(data));
      let sum = 0;
      for (const s of data) sum += s * s;
      const end = endpoint(Math.sqrt(sum / data.length), ms);
      if (end) { clearTimeout(alive); resolve(end); }
    };
    signal?.addEventListener('abort', () => { clearTimeout(alive); resolve('aborted'); }, { once: true });
    source.connect(node);
    node.connect(ctx.destination);
  });

  node.onaudioprocess = null;
  source.disconnect();
  node.disconnect();
  release(); // give the audio route back to playback

  const all = new Float32Array(blocks.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of blocks) { all.set(b, at); at += b.length; }
  return { reason, samples: resample(all, ctx.sampleRate) };
}
