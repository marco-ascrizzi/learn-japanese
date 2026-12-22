// speech/commands.js — Italian voice commands (closed vocabulary, no NLP).

const CARDINALS = ['uno', 'due', 'tre', 'quattro', 'cinque', 'sei', 'sette', 'otto', 'nove', 'dieci'];
const ORDINALS = ['prima', 'seconda', 'terza', 'quarta', 'quinta', 'sesta', 'settima', 'ottava', 'nona', 'decima'];
// iOS dictation writes numbers as digits ("lezione 2"), so accept both.
function cardinal(w) {
  if (/^\d{1,2}$/.test(w ?? '')) return Number(w);
  return CARDINALS.indexOf(w) + 1 || null;
}
const ordinal = (w) => ORDINALS.indexOf(w) + 1 || null;

const normalize = (text) => String(text ?? '')
  .toLowerCase()
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^\p{L}\p{N}\s]/gu, ' ')
  .replace(/\s+/g, ' ')
  .trim();

// Whole words only ("conferma" is not "ferma"). The first matching row wins.
const TABLE = [
  ['next-lesson', /\b(prossima|successiva) lezione\b|\blezione (successiva|prossima)\b/],
  ['previous-lesson', /\blezione precedente\b|\bprecedente lezione\b/],
  ['exit', /\b(esci|chiudi|torna alle lezioni|elenco)\b/],
  ['stop', /\b(ferma|fermo|fermati|stop|pausa|basta)\b/],
  ['repeat', /\b(ripeti|ripetere|come si dice|ancora|di nuovo)\b/],
  ['next', /\b(prossima|prossimo|avanti|successiva|successivo|continua|riprendi)\b/],
  ['previous', /\b(indietro|precedente)\b/],
  ['slower', /\b(lento|lenta|lentamente|piano)\b/],
  ['normal', /\b(normale|veloce)\b/],
  ['practice', /\b(pronuncia|registra)\b/],
  ['help', /\b(aiuto|comandi)\b/],
];

/** → { intent, arg?, raw } or null. start-lesson has arg 0 when no number was said. */
export function parseCommand(raw) {
  const t = normalize(raw);
  if (!t) return null;
  const m = t.match(/\blezione (?:numero )?(\w+)/);
  const n = cardinal(m?.[1]) ?? ordinal(t.match(/\b(\w+) lezione\b/)?.[1]) ?? cardinal(t);
  if (n !== null) return { intent: 'start-lesson', arg: n, raw };
  if (/\b(inizia|comincia|ricomincia)\b/.test(t)) return { intent: 'start-lesson', arg: 0, raw };
  const row = TABLE.find(([, re]) => re.test(t));
  return row ? { intent: row[0], raw } : null;
}

export const HELP_TEXT_IT =
  'Puoi dire: prossima, indietro, ripeti, più lento, normale, pronuncia, ferma, ' +
  'lezione due, oppure esci.';
