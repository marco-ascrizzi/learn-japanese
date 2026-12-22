// The real Worker with a fake Whisper; GET /_calls tells the test what it received.
// Odd calls hear a bad accent, even calls the right phrase.
import worker from '../worker/index.js';

const calls = [];
const AI = { async run(model, input) { calls.push({ model, ...input }); return { text: calls.length % 2 ? 'えきわ どくでづか。' : '駅は どこですか。' }; } };

export default {
  fetch: (request, env) => (new URL(request.url).pathname === '/_calls'
    ? Response.json(calls) : worker.fetch(request, { ...env, AI, ACCESS_CODE: 'prova' })),
};
