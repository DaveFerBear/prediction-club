import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isCandidate } from './candidates';

const source = { handle: 'author', authorId: '5', postId: '27', postedAt: '2026-12-20T00:00:00Z' };

test('standalone greetings, links, reactions and mentions do not require research', () => {
  for (const text of [
    '',
    '😂💯',
    '!!',
    '@name_12 👍',
    'https://t.co/a123',
    'GM!',
    'Thanks @friend 🙏',
  ]) {
    assert.equal(isCandidate({ source, text }), false, text);
  }
});

test('implicit, short, numerical and non-English calls survive without specific forecast wording', () => {
  for (const text of [
    'The dots add up.',
    '🟠',
    '4–0',
    '明天见',
    '$GM',
    'Thanks @friend, Friday!',
    'Soon',
  ]) {
    assert.equal(isCandidate({ source, text }), true, text);
  }
});

test('a quote can supply context for an otherwise opaque response', () => {
  for (const text of ['Exactly.', '🎯', '']) {
    assert.equal(isCandidate({ source, text, quote: 'A launch by Friday.' }), true, text);
  }
  assert.equal(isCandidate({ source, text: 'Wow', quote: '  ' }), false);
});
