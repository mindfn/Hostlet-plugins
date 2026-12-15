import assert from 'node:assert/strict';
import { test } from 'node:test';
import { devinRetryAt } from '../index.ts';
import modelLimits from './model-limit.json' with { type: 'json' };

type FixtureError = (typeof modelLimits)[number]['error'];

test('devinRetryAt parses exported model-limit reset evidence', () => {
  for (const row of modelLimits) {
    assert.equal(devinRetryAt(row.error, Date.parse(row.received)), Date.parse(row.reset), row.received);
  }
});

test('devinRetryAt crosses the UTC year boundary when the date is explicit', () => {
  const error: FixtureError = {
    ...modelLimits[0]!.error,
    message: 'You have reached the rate limit for this model. Please try again later or switch to a different model. Your limit will reset in 2 minutes (at Jan 1 00:01 UTC).',
  };
  assert.equal(devinRetryAt(error, Date.parse('2026-12-31T23:59:30Z')), Date.parse('2027-01-01T00:01:00Z'));
});

function limited(message: string): FixtureError {
  return { ...modelLimits[0]!.error, message };
}

test('devinRetryAt rejects malformed, expired and unrelated reset messages', () => {
  const prefix = 'You have reached the rate limit for this model. Please try again later or switch to a different model. Your limit will reset in 5 minutes';
  const now = Date.parse('2026-12-01T20:02:00Z');
  const invalid = [
    limited(`${prefix} (at 24:10 UTC).`),
    limited(`${prefix} (at 23:60 UTC).`),
    limited(`${prefix} (at Xxx 2 20:10 UTC).`),
    limited(`${prefix} (at Feb 30 20:10 UTC).`),
    limited(`${prefix} (at 20:01 UTC).`),
    limited('Provider unavailable. Retry at 20:10 UTC.'),
    limited(`${prefix} (at 20:10).`),
    limited('You have reached the rate limit for this model. Please try again later or switch to a different model. Your limit will reset in 5 minutes.'),
    limited('You have reached the rate limit for this model.'),
  ];
  for (const error of invalid) assert.equal(devinRetryAt(error, now), undefined, error.message);
});

test('devinRetryAt requires the Devin unavailable retryable provider error', () => {
  const valid = modelLimits[0]!.error;
  const now = Date.parse(modelLimits[0]!.received);
  const wrongKind = { ...valid, data: { ...valid.data, 'cognition.ai/errorKind': 'resource_exhausted' } };
  const wrongCode = { ...valid, code: -32011 };
  const notRetryable = { ...valid, data: { ...valid.data, 'cognition.ai/retryable': false } };
  for (const error of [wrongKind, wrongCode, notRetryable]) assert.equal(devinRetryAt(error, now), undefined);
});
