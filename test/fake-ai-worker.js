// The real Worker with a fake Whisper; GET /_calls tells the test what it received.
import worker from '../worker/index.js';

const calls = [];
const AI = { async run(model, input) { calls.push({ model, ...input }); return { text: 'えきわ どくでづか。' }; } };

export default {
  fetch: (request, env) => (new URL(request.url).pathname === '/_calls'
    ? Response.json(calls) : worker.fetch(request, { ...env, AI, ACCESS_CODE: 'prova' })),
};
