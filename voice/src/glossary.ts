/**
 * The first calibration step: a glossary that fixes what a recogniser predictably gets wrong.
 *
 * Entries come from two places. Members give their name and handle, so "艾特 clay" becomes "@claude" and
 * "clay" becomes "Clay". The owner's terms in the plugin settings add project words, one per line: either the
 * correct spelling alone (used as a recognition hint and to fix letter case), or `错写1, 错写2 => 正写`.
 */

export interface Rule {
  /** Spellings to replace. Matched case-insensitively; Latin words only at word boundaries. */
  from: string[];
  to: string;
}

export interface MemberName { name: string; handle: string }

export interface Glossary {
  rules: Rule[];
  /** Correct spellings, passed to the recogniser and the polishing model as hints. */
  words: string[];
  /** Member names and handles, used to turn a spoken "at" into a mention. */
  mentions: { names: string[]; handle: string }[];
}

export function parseTerms(lines: readonly string[]): Rule[] {
  const rules: Rule[] = [];
  for (const raw of lines.flatMap((x) => x.split(/\r?\n/))) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const arrow = line.split(/\s*(?:=>|→|->)\s*/);
    if (arrow.length >= 2) {
      const to = arrow[arrow.length - 1]!.trim();
      const from = arrow.slice(0, -1).join(',').split(/[,，、]/).map((x) => x.trim()).filter(Boolean);
      if (to && from.length) rules.push({ from, to });
    } else {
      rules.push({ from: [line], to: line });
    }
  }
  return rules;
}

export function buildGlossary(members: readonly MemberName[], terms: readonly string[], records: readonly { term: string; aliases: string }[] = []): Glossary {
  const rules = [...parseTerms(terms), ...records.filter(r => typeof r?.term === 'string' && typeof r.aliases === 'string').map(r => ({ to: r.term.trim(), from: r.aliases.split(/[,，、\n]/).map(s => s.trim()).filter(Boolean) })).filter(r => r.to && r.from.length)];
  const mentions = members.filter((m) => m.handle).map((m) => ({ names: [...new Set([m.name, m.handle, ...rules.filter(r => r.to === m.name || r.to === '@' + m.handle).flatMap(r => r.from)].filter(Boolean))], handle: m.handle }));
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

/** Spoken cues for "@": the letters, the Chinese loan word, the symbol itself. */
const AT = '(?:@|＠|艾特|爱特|at(?=\\s))';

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
