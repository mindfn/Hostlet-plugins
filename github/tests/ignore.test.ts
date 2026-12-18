import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultGlobalIgnoreRules, evaluateIgnore, mergeIgnoreRules } from '../src/ignore.ts';

test('ignore engine: repo-level rules override defaults cleanly and blocklist wins over allowlist', () => {
  const defaults = defaultGlobalIgnoreRules({
    defaultIgnoreBots: true,
    defaultIgnoreSelf: true,
    defaultIgnorePatterns: '^@(codex|copilot)\\s+review$',
  });
  const merged = mergeIgnoreRules(
    defaults,
    {
      ignoreAuthors: ['spam-user', 'repo-spam'],
      allowAuthors: ['alice', 'bob', 'spam-user'],
      botAllowlist: ['chatgpt-codex-connector[bot]'],
      ignorePatterns: ['^@(codex|copilot)\\s+review$', '^/lgtm$'],
    },
  );

  assert.equal(evaluateIgnore({ eventType: 'inline_comment', actor: 'spam-user', body: 'hi' }, merged, 'me').ignored, true);
  assert.equal(evaluateIgnore({ eventType: 'inline_comment', actor: 'repo-spam', body: 'hi' }, merged, 'me').ignored, true);
  assert.equal(evaluateIgnore({ eventType: 'inline_comment', actor: 'alice', body: 'looks good' }, merged, 'me').ignored, false);
  assert.equal(evaluateIgnore({ eventType: 'inline_comment', actor: 'charlie', body: 'hi' }, merged, 'me').ignored, true);
  assert.equal(evaluateIgnore({ eventType: 'conversation_comment', actor: 'alice', body: '@codex review' }, merged, 'me').ignored, true);
  assert.equal(evaluateIgnore({ eventType: 'conversation_comment', actor: 'alice', body: '/lgtm' }, merged, 'me').ignored, true);
  // Real prose after @codex review must NOT be ignored by anchored pattern
  assert.equal(evaluateIgnore({ eventType: 'conversation_comment', actor: 'alice', body: '@codex review please check line 12' }, merged, 'me').ignored, false);
});

test('ignore engine: bot filtering, botAllowlist, self-echo, and non-author CI/conflict bypass', () => {
  const rules = defaultGlobalIgnoreRules({
    ignoreBots: true,
    botAllowlist: 'chatgpt-codex-connector[bot]',
    ignoreSelf: true,
  });

  // Self echo suppressed
  assert.equal(evaluateIgnore({ eventType: 'issue_comment', actor: 'MindFn', body: 'my own reply' }, rules, 'mindfn').reason, 'self_echo');

  // Unlisted bot suppressed
  assert.equal(
    evaluateIgnore({ eventType: 'conversation_comment', actor: 'codecov[bot]', actorType: 'Bot', body: 'coverage 99%' }, rules, 'mindfn').ignored,
    true,
  );
  // Allowlisted bot passes
  assert.equal(
    evaluateIgnore({ eventType: 'inline_comment', actor: 'chatgpt-codex-connector[bot]', actorType: 'Bot', body: 'bug found' }, rules, 'mindfn').ignored,
    false,
  );

  // CI & conflict ignore author rules, only respect ignoreEventKinds
  assert.equal(evaluateIgnore({ eventType: 'ci_terminal', actor: 'github-actions', actorType: 'Bot' }, rules, 'mindfn').ignored, false);
  assert.equal(evaluateIgnore({ eventType: 'conflict', actor: 'mindfn' }, rules, 'mindfn').ignored, false);

  const ciMuted = mergeIgnoreRules(rules, { ignoreEventKinds: ['ci_terminal'] });
  assert.equal(evaluateIgnore({ eventType: 'ci_terminal', actor: 'github-actions', actorType: 'Bot' }, ciMuted, 'mindfn').ignored, true);
});

test('ignore engine: onlyMentioned filters comments without @mention (defaulting to selfLogin) while preserving CI/conflict', () => {
  const base = defaultGlobalIgnoreRules({ ignoreSelf: true });
  const mentionSelf = mergeIgnoreRules(base, { onlyMentioned: true, mentionAccounts: [] });

  assert.equal(
    evaluateIgnore({ eventType: 'issue_comment', actor: 'alice', body: 'general discussion without ping' }, mentionSelf, 'mindfn').reason,
    'only_mentioned_not_matched',
  );
  assert.equal(
    evaluateIgnore({ eventType: 'issue_comment', actor: 'alice', body: 'cc @mindfn can you check?' }, mentionSelf, 'mindfn').ignored,
    false,
  );
  // Non-comment structural events bypass onlyMentioned
  assert.equal(
    evaluateIgnore({ eventType: 'ci_terminal', actor: 'github-actions', actorType: 'Bot' }, mentionSelf, 'mindfn').ignored,
    false,
  );
  assert.equal(
    evaluateIgnore({ eventType: 'conflict', actor: 'alice' }, mentionSelf, 'mindfn').ignored,
    false,
  );

  // Explicit mentionAccounts override
  const mentionTeam = mergeIgnoreRules(base, { onlyMentioned: true, mentionAccounts: ['reviewer-a', 'reviewer-b'] });
  assert.equal(
    evaluateIgnore({ eventType: 'inline_comment', actor: 'alice', body: 'hey @reviewer-b look here' }, mentionTeam, 'mindfn').ignored,
    false,
  );
  assert.equal(
    evaluateIgnore({ eventType: 'inline_comment', actor: 'alice', body: 'hey @mindfn look here' }, mentionTeam, 'mindfn').reason,
    'only_mentioned_not_matched',
  );
});

test('ignore engine: head_changed respects ignoreSelf without blocking collaborator pushes, bots, or CI/conflict/state', () => {
  const strict = mergeIgnoreRules(
    defaultGlobalIgnoreRules({ ignoreSelf: true, ignoreBots: true }),
    { allowAuthors: ['alice'], onlyMentioned: true },
  );

  // Self push suppressed under ignoreSelf=true (case-insensitive)
  assert.deepEqual(
    evaluateIgnore({ eventType: 'head_changed', actor: 'OctoCat' }, strict, 'octocat'),
    { ignored: true, reason: 'self_echo' },
  );

  // Other users, bots, and unknown commit actors are NOT dropped by allowAuthors/ignoreBots/onlyMentioned
  assert.equal(evaluateIgnore({ eventType: 'head_changed', actor: 'bob' }, strict, 'octocat').ignored, false);
  assert.equal(evaluateIgnore({ eventType: 'head_changed', actor: 'dependabot[bot]', actorType: 'Bot' }, strict, 'octocat').ignored, false);
  assert.equal(evaluateIgnore({ eventType: 'head_changed', actor: 'unknown' }, strict, 'octocat').ignored, false);

  // Turning off ignoreSelf lets self pushes notify
  const selfAllowed = mergeIgnoreRules(strict, { ignoreSelf: false });
  assert.equal(evaluateIgnore({ eventType: 'head_changed', actor: 'octocat' }, selfAllowed, 'octocat').ignored, false);

  // Critical non-author signals from self-authored PRs remain delivered
  assert.equal(evaluateIgnore({ eventType: 'ci_terminal', actor: 'octocat' }, strict, 'octocat').ignored, false);
  assert.equal(evaluateIgnore({ eventType: 'conflict', actor: 'octocat' }, strict, 'octocat').ignored, false);
  assert.equal(evaluateIgnore({ eventType: 'state_changed', actor: 'octocat' }, strict, 'octocat').ignored, false);
});
