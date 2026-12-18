import {
  ALL_EVENT_KINDS,
  mentionsAnyAccount,
  splitPatterns,
  splitTokens,
  type EffectiveIgnoreRules,
  type EventKind,
  type IgnoreRulePatch,
} from './model.ts';

const VALID_EVENT_KINDS = new Set<string>(ALL_EVENT_KINDS);

export function parseEventKinds(raw: string | string[] | undefined | null): EventKind[] {
  return splitTokens(raw)
    .map((k) => k.toLowerCase())
    .filter((k): k is EventKind => VALID_EVENT_KINDS.has(k));
}

export function defaultGlobalIgnoreRules(config: Record<string, unknown> = {}): EffectiveIgnoreRules {
  const ignoreBots = typeof config.defaultIgnoreBots === 'boolean'
    ? config.defaultIgnoreBots
    : typeof config.ignoreBots === 'boolean'
      ? config.ignoreBots
      : true;
  const ignoreSelf = typeof config.defaultIgnoreSelf === 'boolean'
    ? config.defaultIgnoreSelf
    : typeof config.ignoreSelf === 'boolean'
      ? config.ignoreSelf
      : true;
  const patternsRaw = config.defaultIgnorePatterns ?? config.ignorePatterns ?? '^@(codex|copilot)\\s+review$';

  return {
    ignoreAuthors: splitTokens(config.ignoreAuthors as string | string[] | undefined),
    allowAuthors: splitTokens(config.allowAuthors as string | string[] | undefined),
    ignoreBots,
    botAllowlist: splitTokens(config.botAllowlist as string | string[] | undefined),
    ignoreSelf,
    ignorePatterns: splitPatterns(patternsRaw as string | string[]),
    ignoreEventKinds: parseEventKinds(config.ignoreEventKinds as string | string[] | undefined),
    onlyMentioned: Boolean(config.onlyMentioned ?? false),
    mentionAccounts: splitTokens(config.mentionAccounts as string | string[] | undefined),
  };
}

function dedupeLower(list: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const clean = item.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

export function mergeIgnoreRules(
  defaults: EffectiveIgnoreRules,
  ...patches: (IgnoreRulePatch | undefined | null)[]
): EffectiveIgnoreRules {
  let result: EffectiveIgnoreRules = {
    ignoreAuthors: [...defaults.ignoreAuthors],
    allowAuthors: [...defaults.allowAuthors],
    ignoreBots: defaults.ignoreBots,
    botAllowlist: [...defaults.botAllowlist],
    ignoreSelf: defaults.ignoreSelf,
    ignorePatterns: [...defaults.ignorePatterns],
    ignoreEventKinds: [...defaults.ignoreEventKinds],
    onlyMentioned: defaults.onlyMentioned,
    mentionAccounts: [...defaults.mentionAccounts],
  };
  for (const patch of patches) {
    if (!patch) continue;
    result = {
      ignoreAuthors: patch.ignoreAuthors !== undefined ? dedupeLower(patch.ignoreAuthors) : result.ignoreAuthors,
      allowAuthors: patch.allowAuthors !== undefined ? dedupeLower(patch.allowAuthors) : result.allowAuthors,
      ignoreBots: patch.ignoreBots !== undefined ? patch.ignoreBots : result.ignoreBots,
      botAllowlist: patch.botAllowlist !== undefined ? dedupeLower(patch.botAllowlist) : result.botAllowlist,
      ignoreSelf: patch.ignoreSelf !== undefined ? patch.ignoreSelf : result.ignoreSelf,
      ignorePatterns: patch.ignorePatterns !== undefined ? [...new Set(patch.ignorePatterns.filter(Boolean))] : result.ignorePatterns,
      ignoreEventKinds: patch.ignoreEventKinds !== undefined
        ? (dedupeLower(patch.ignoreEventKinds) as EventKind[])
        : result.ignoreEventKinds,
      onlyMentioned: patch.onlyMentioned !== undefined ? patch.onlyMentioned : result.onlyMentioned,
      mentionAccounts: patch.mentionAccounts !== undefined ? dedupeLower(patch.mentionAccounts) : result.mentionAccounts,
    };
  }
  return result;
}

export function isBotActor(author: string, actorType?: string | null): boolean {
  if (actorType?.toLowerCase() === 'bot') return true;
  return author.trim().toLowerCase().endsWith('[bot]');
}

function inList(login: string, list: readonly string[]): boolean {
  const target = login.trim().toLowerCase();
  return list.some((entry) => entry.trim().toLowerCase() === target);
}

function matchesAnyPattern(body: string, patterns: readonly string[]): string | null {
  const text = body.trim();
  if (!text || !patterns.length) return null;
  for (const pattern of patterns) {
    try {
      const re = new RegExp(pattern, 'i');
      if (re.test(text)) return pattern;
    } catch {
      if (text.toLowerCase().includes(pattern.toLowerCase())) return pattern;
    }
  }
  return null;
}

export interface IgnoreCandidate {
  eventType: EventKind;
  actor?: string | null;
  actorType?: string | null;
  body?: string | null;
}

export interface IgnoreVerdict {
  ignored: boolean;
  reason: string | null;
}

const SELF_ONLY_EVENTS = new Set<EventKind>([
  'head_changed',
]);

const AUTHOR_FILTERED_EVENTS = new Set<EventKind>([
  'conversation_comment',
  'inline_comment',
  'review_decision',
  'review_thread',
  'issue_comment',
]);

const COMMENT_EVENTS = new Set<EventKind>([
  'conversation_comment',
  'inline_comment',
  'issue_comment',
]);

/**
 * Evaluate whether an observed event should be suppressed from notification/wake.
 * IMPORTANT: Never use this to block collection or cursor advancement.
 */
export function evaluateIgnore(
  candidate: IgnoreCandidate,
  rules: EffectiveIgnoreRules,
  selfLogin?: string | null,
): IgnoreVerdict {
  if (rules.ignoreEventKinds.includes(candidate.eventType)) {
    return { ignored: true, reason: `event_kind:${candidate.eventType}` };
  }
  const actor = (candidate.actor ?? '').trim();
  if (SELF_ONLY_EVENTS.has(candidate.eventType)) {
    if (actor && rules.ignoreSelf && selfLogin && actor.toLowerCase() === selfLogin.trim().toLowerCase()) {
      return { ignored: true, reason: 'self_echo' };
    }
    return { ignored: false, reason: null };
  }
  if (!AUTHOR_FILTERED_EVENTS.has(candidate.eventType)) {
    return { ignored: false, reason: null };
  }

  if (actor) {
    if (rules.ignoreSelf && selfLogin && actor.toLowerCase() === selfLogin.trim().toLowerCase()) {
      return { ignored: true, reason: 'self_echo' };
    }
    if (rules.ignoreAuthors.length && inList(actor, rules.ignoreAuthors)) {
      return { ignored: true, reason: `author_blocklist:${actor}` };
    }
    if (rules.allowAuthors.length && !inList(actor, rules.allowAuthors)) {
      return { ignored: true, reason: `not_in_allowlist:${actor}` };
    }
    if (rules.ignoreBots && isBotActor(actor, candidate.actorType)) {
      const explicitlyAllowed =
        (rules.botAllowlist.length && inList(actor, rules.botAllowlist)) ||
        (rules.allowAuthors.length && inList(actor, rules.allowAuthors));
      if (!explicitlyAllowed) {
        return { ignored: true, reason: `bot_ignored:${actor}` };
      }
    }
  } else if (rules.allowAuthors.length) {
    return { ignored: true, reason: 'unknown_actor_not_in_allowlist' };
  }

  if (candidate.body && rules.ignorePatterns.length) {
    const matched = matchesAnyPattern(candidate.body, rules.ignorePatterns);
    if (matched) {
      return { ignored: true, reason: `pattern_ignored:${matched}` };
    }
  }

  // "Only watch @account" filter for comments (defaults to selfLogin when accounts list is empty).
  if (rules.onlyMentioned && COMMENT_EVENTS.has(candidate.eventType)) {
    const targets = rules.mentionAccounts.length ? rules.mentionAccounts : (selfLogin ? [selfLogin] : []);
    if (targets.length && !mentionsAnyAccount(candidate.body, targets)) {
      return { ignored: true, reason: 'only_mentioned_not_matched' };
    }
  }

  return { ignored: false, reason: null };
}
