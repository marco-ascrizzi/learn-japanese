// speech/commands.js — Italian command grammar, closed vocabulary
// (plan.md §5 step 4; grammar table in plan.md §3.4).
//
// Matching = keyword/phrase scoring against a small table, no NLP library.
// Recognition language is it-IT (plan §3.4); confidence is NOT used as a
// grading signal (plan §1.1) — garbled input simply yields no intent and the
// state machine stays in / returns to LISTENING.
//
// Notes on the table:
// - "exit" is NOT destructive in Phase 1 (the lesson state is just UI), so it
//   goes straight to IDLE; the plan's "confirm verbally only if ambiguous"
//   applies only if a Phase 2 action becomes destructive.
// - Numbers uno..dieci are mapped for lesson selection (plan §3.4).

const NUMBER_WORDS = Object.freeze({
  uno: 1, due: 2, tre: 3, quattro: 4, cinque: 5,
  sei: 6, sette: 7, otto: 8, nove: 9, dieci: 10,
});

/** Lowercase, strip accents and punctuation → plain ASCII-ish tokens. */
function normalize(text) {
  return String(text ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // 'più' → 'piu'
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Ordered phrase table (plan §3.4). Earlier entries win: multi-word phrases
// like 'come si dice' and 'chiudi lezione' are checked before generic words.
const TABLE = Object.freeze([
  // 'start-lesson' is not in the table: it is resolved above, from the number word.
  { intent: 'stop',         phrases: ['ferma', 'stop', 'pausa'] },
  { intent: 'exit',         phrases: ['esci', 'chiudi lezione'] },
  { intent: 'repeat',       phrases: ['ripeti', 'come si dice'] },
  { intent: 'next',         phrases: ['prossima', 'avanti', 'successiva'] },
  { intent: 'previous',     phrases: ['indietro', 'precedente'] },
  { intent: 'slower',       phrases: ['piu lento', 'lento'] }, // 'lento' alone accepted as synonym
  { intent: 'normal',       phrases: ['normale'] },
  { intent: 'help',         phrases: ['aiuto'] },
]);

/**
 * Parse recognized text into { intent, arg?, raw } or null (no match → the
 * state machine treats it as garbled input and stays in LISTENING).
 * `maxLesson` optionally bounds 'start-lesson' (lessons beyond the loaded
 * count come back as intent 'start-lesson' too; the state machine validates).
 */
export function parseCommand(raw) {
  const t = normalize(raw);
  if (!t) return null;

  // 1. Lesson selection: "inizia la lezione due", "lezione tre", or a bare number.
  const m = t.match(/\blezione\s+(\w+)\b/);
  if (m && NUMBER_WORDS[m[1]] != null) {
    return { intent: 'start-lesson', arg: NUMBER_WORDS[m[1]], raw };
  }
  if (NUMBER_WORDS[t] != null) {
    return { intent: 'start-lesson', arg: NUMBER_WORDS[t], raw };
  }
  // "inizia" without a number is still a start intent (current lesson restart).
  if (/\binizia\b/.test(t)) {
    return { intent: 'start-lesson', arg: 0, raw }; // 0 = current/first, caller decides
  }

  // 2. Phrase table: substring match on the normalized string (handles extra
  //    words around the keyword, e.g. "ferma per favore").
  for (const row of TABLE) {
    for (const p of row.phrases) {
      if (t.includes(p)) {
        return { intent: row.intent, raw };
      }
    }
  }

  return null; // garbled / out of grammar
}

/** Text read aloud for the 'help' intent (plan §3.4 command list). */
export const HELP_TEXT_IT =
  'Comandi: inizia la lezione uno, fermo, ripeti, prossima, indietro, ' +
  'più lento, normale, aiuto, esci.oppure usa i pulsanti a schermo.';