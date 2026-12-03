/**
 * The first calibration step: a glossary that fixes what a recogniser predictably gets wrong.
 *
 * Entries come from two places. Members give their name and handle, so "艾特 clay" becomes "@claude" and
 * "clay" becomes "Clay". Each project glossary record gives a canonical spelling and optional spoken aliases.
 */

export interface Rule {
  /** Spellings to replace. Matched case-insensitively; Latin words only at word boundaries. */
  from: string[];
  to: string;
}

export interface MemberName { name: string; handle: string }
export interface GlossaryRecord { term: string; aliases?: string }

export interface Glossary {
  rules: Rule[];
  /** Correct spellings, passed to the recogniser and the polishing model as hints. */
  words: string[];
  /** Member names and handles, used to turn a spoken "at" into a mention. */
  mentions: { names: string[]; handle: string }[];
}

export function buildGlossary(members: readonly MemberName[], records: readonly GlossaryRecord[]): Glossary {
  const rules: Rule[] = [];
  for (const record of records) {
    const term = record.term.trim();
    if (!term) continue;
    const aliases = (record.aliases || '').split(/[,，、\n]/).map(alias => alias.trim()).filter(Boolean);
    rules.push({ to: term, from: [...new Set([term, ...aliases])] });
  }
  const mentions = members.filter(m => m.handle).map(m => {
    const aliases = rules.filter(r => r.to === m.name || r.to === '@' + m.handle).flatMap(r => r.from);
    return { names: [...new Set([m.name, m.handle, ...aliases].filter(Boolean))], handle: m.handle };
  });
  for (const m of members) if (m.name) rules.push({ from: [m.name], to: m.name });
  const words = [...new Set([...rules.map((r) => r.to), ...members.flatMap((m) => [m.name, `@${m.handle}`].filter((x) => x && x !== '@'))])];
  return { rules, words, mentions };
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const latin = (s: string) => /^[\x00-\x7f]+$/.test(s);
/** A pattern for one spelling: letters may be split by spaces the recogniser inserted ("Hos tlet"). */
function spelling(word: string): string {
  const body = [...word].map((ch) => (/\s/.test(ch) ? '\\s*' : escape(ch))).join(latin(word) ? '\\s?' : '\\s*');
  return latin(word) ? `(?<![A-Za-z0-9_])${body}(?![A-Za-z0-9_])` : body;
}

/** Apple Speech can transcribe the spoken 艾特 as 派特. Each cue must be followed by a member name. */
const AT = '(?:@|＠|艾特|爱特|派特|at(?=\\s))';

export function applyGlossary(text: string, glossary: Glossary): string {
  let out = text;
  // Mentions first, so the name inside "艾特 Clay" is not first rewritten by a plain rule.
  for (const m of glossary.mentions) {
    const names = [...m.names].sort((a, b) => b.length - a.length).map(spelling).join('|');
    out = out.replace(new RegExp(`${AT}\\s*(?:${names})`, 'giu'), `@${m.handle}`);
  }
  const ordered = glossary.rules.flatMap((r) => r.from.map((from) => ({ from, to: r.to }))).sort((a, b) => b.from.length - a.from.length);
  for (const { from, to } of ordered) {
    // Leave an existing mention alone: "@claude" must not become "@Clay".
    out = out.replace(new RegExp(`(?<!@)${spelling(from)}`, 'giu'), to);
  }
  return out;
}
