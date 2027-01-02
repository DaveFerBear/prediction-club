import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseJsonPage } from './teapaw-json-parse';

const account = { handle: 'Example', authorId: '123456789012345678' };
const author = { id: account.authorId, username: 'example', name: 'Example' };
const id = '2137375711996572027';
const earlier = '2137368581986021785';
const oldest = '2135151487949128022';
const sample = { id, author, text: 'Launch 🚀\n on Friday', created_at: '2026-12-28T02:30:54Z' };
function parse(data: unknown[], cursor?: string) {
  return parseJsonPage(
    JSON.stringify({ data, meta: { result_count: data.length, cursor } }),
    account
  );
}

test('JSON posts retain exact IDs, millisecond time, authorship, quotes and cursor', () => {
  const quote = { id: earlier, text: 'Wait until\n Saturday', reply_to: ['other'] };
  assert.deepEqual(parse([{ ...sample, quote, conversation_id: id }], 'v2:abc+12='), {
    posts: [
      {
        source: { ...account, postId: id, postedAt: '2026-12-28T02:30:54.917Z' },
        text: 'Launch 🚀 on Friday',
        quote: 'Wait until Saturday',
      },
    ],
    anchors: [id],
    next: 'v2:abc+12=',
  });
});

test('reply indicators belong to the authored post and duplicates preserve them', () => {
  for (const reply of [
    { in_reply_to_status_id: earlier },
    { reply_to: ['other'] },
    { conversation_id: oldest },
  ]) {
    const page = parse([{ ...sample, ...reply }, sample]);
    assert.equal(page.posts.length, 1);
    assert.equal(page.posts[0].isReply, true);
    assert.deepEqual(page.anchors, [id]);
  }
  const quote = { text: 'Hidden', unavailable: 'post removed' };
  assert.equal(parse([{ ...sample, quote }]).posts[0].quote, undefined);
});

test('old thread context and pins cannot terminate gap recovery', () => {
  const page = parse([{ ...sample, id: oldest, pinned: true }, { ...sample, id: earlier }, sample]);
  assert.deepEqual(
    page.posts.map((p) => p.source.postId),
    [id, earlier, oldest]
  );
  assert.deepEqual(page.anchors, [id]);
  const child = { ...sample, in_reply_to_status_id: earlier, conversation_id: oldest };
  assert.deepEqual(parse([child, { ...sample, id: earlier }, { ...sample, id: oldest }]).anchors, [
    id,
  ]);
});

test('skip context from other authors, unavailable stubs and all forms of repost', () => {
  const page = parse(
    [
      { id: '0', unavailable: 'tombstone' },
      { ...sample, author: { id: '8', username: 'other' } },
      { ...sample, repost_id: earlier },
      { ...sample, reposted_at: sample.created_at },
      { ...sample, reposted_by: author },
    ],
    'next'
  );
  assert.deepEqual(page, { posts: [], anchors: [], next: 'next' });
  assert.deepEqual(parse([]), { posts: [], anchors: [] });
  assert.deepEqual(parse([], 'next'), page);
});

test('media-only posts can establish continuity without adopting quoted predictions', () => {
  const onlyMedia = { ...sample, text: '   ', media: [{}], quote: { text: 'Tomorrow' } };
  assert.deepEqual(parse([onlyMedia]), { posts: [], anchors: [id] });
});

test('reject handle reassignments and renamed authors even alongside valid posts', () => {
  for (const identity of [
    { ...author, id: '6' },
    { ...author, username: 'other' },
  ]) {
    assert.throws(
      () => parse([sample, { ...sample, id: earlier, author: identity }]),
      /author mismatch/
    );
  }
});

test('malformed or partial responses cannot advance a checkpoint or expose response data', () => {
  for (const text of [
    '<html>private info</html>',
    '{"data":',
    '{"data":[]}',
    '{"data":[],"meta":{"result_count":1}}',
    '{"data":[],"meta":{"result_count":0},"errors":[{"detail":"private info"}]}',
  ])
    assert.throws(() => parseJsonPage(text, account), { message: 'Invalid TeaPaw timeline' });
  for (const row of [
    { ...sample, id: 123 },
    { ...sample, id: '0' },
    { ...sample, author: { id: 123, username: 'example' } },
    { ...sample, author: undefined },
    { ...sample, text: undefined },
    { ...sample, text: 'Conflicting content' },
  ])
    assert.throws(() => parse([sample, row]), /Invalid TeaPaw timeline/);
  for (const cursor of ['', 'bad\nheader', 'x'.repeat(4097)]) {
    assert.throws(() => parse([sample], cursor), /Invalid TeaPaw timeline/);
  }
});
