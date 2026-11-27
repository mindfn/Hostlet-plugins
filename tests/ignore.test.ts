import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultGlobalIgnoreRules, evaluateIgnore, mergeIgnoreRules } from '../src/ignore.ts';

test('ignore engine: blocklist wins over allowlist and merges additively across layers', () => {
  const globalRules = defaultGlobalIgnoreRules({
    ignoreAuthors: 'spam-user, noisy',
    allowAuthors: 'alice, bob, spam-user',
    ignoreBots: true,
    botAllowlist: 'chatgpt-codex-connector[bot]',
    ignorePatterns: '^@(codex|copilot)\\s+review$',
  });
  const merged = mergeIgnoreRules(
    globalRules,
    { ignoreAuthors: ['repo-spam'] },
    { ignorePatterns: ['^/lgtm$'] },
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
