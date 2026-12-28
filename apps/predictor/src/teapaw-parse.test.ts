import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseHtml, parseRss } from './teapaw-parse';

const account = { handle: 'Example', authorId: '123456789012345678' };
const id = '2137375711996572027';
const prior = '2137368581986021785';
const pinned = '2135151487949128022';
const profile = 'https://www.teapaw.org/example';
const post = {
  source: { ...account, postId: id, postedAt: '2026-12-28T02:30:54.917Z' },
  text: 'I think 🚀 Friday & Saturday',
  quote: 'Their forecast is different.',
};

function rss(items: string) {
  return `<?xml version="1.0"?><rss xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:atom="http://www.w3.org/2005/Atom">
    <channel><link>${profile}</link><atom:link href="${profile}/with_replies/rss" rel="self" />
    ${items}</channel></rss>`;
}

function item(postId: string, title = 'R to @other: truncated…') {
  return `<item>
    <title>${title}</title><dc:creator>@Example</dc:creator>
    <link>${profile}/status/${postId}</link><guid isPermaLink="false">${postId}</guid>
    <description><![CDATA[<p>I think 🚀<br>Friday &amp; Saturday</p><hr/>
      <blockquote><b>Someone (@other)</b><p><p>Their forecast is different.</p></p>
      <footer><a href="/other/status/1">quote link</a></footer></blockquote>]]></description>
    <pubDate>Mon, 28 Dec 2026 02:30:54 GMT</pubDate>
  </item>`;
}

function html(cards: string) {
  return `<html><head><link rel="canonical" href="${profile}/with_replies"></head><body>
    <div class="profile-banner"><img src="https://pbs.twimg.com/profile_banners/${account.authorId}/123/1500x500"></div>
    <a href="/example" class="profile-card-username">@Example</a>
    <div class="timeline"><div class="timeline-item show-more"><a href="/Example/with_replies">Load newest</a></div>
    ${cards}</div></body></html>`;
}

function card(postId: string, classes = '') {
  return `<div class="timeline-item author-Example ${classes}" data-username="Example">
    <a class="tweet-link" href="/Example/status/${postId}#m"></a>
    <div class="tweet-body">
      <div class="tweet-content media-body">I think <img class="emoji" alt="🚀"><br>Friday &amp; Saturday</div>
      <div class="quote"><a class="quote-link" href="/other/status/1"></a>
        <div class="quote-text">Their forecast is different.</div></div>
    </div>
  </div>`;
}
const loadMore =
  '<div class="show-more"><a href="/Example/with_replies?cursor=v2%3Aabc%2B12%3D">Load more</a></div>';

test('TeaPaw RSS reads the full description and preserves author, emoji, quote, ID and millisecond time', () => {
  assert.deepEqual(parseRss(rss(item(id)), account), { posts: [post], anchors: [id] });
  const urlGuid = item(id).replace(`>${id}</guid>`, `>${profile}/status/${id}</guid>`);
  assert.deepEqual(parseRss(rss(urlGuid), account).posts, [post]);
});

test('RSS ignores self-reposts and other authors and excludes pins and thread parents from overlap', () => {
  const items = [
    item(pinned, 'Pinned: earlier'),
    item('2', 'RT @Example (by @Example): earlier'),
    item('3').replaceAll(/example/gi, 'other'),
    item(prior),
    item(id),
    item(id),
  ];
  const parsed = parseRss(rss(items.join('')), account);
  assert.deepEqual(
    parsed.posts.map((x) => x.source.postId),
    [id, prior, pinned]
  );
  assert.deepEqual(parsed.anchors, [id]);
});

test('media-only cards preserve continuity without turning quoted claims into authored text', () => {
  const media = item(id).replace(/<p>I think.*?<\/p>/, '<p></p><img alt="clipping">');
  const empty = card(id).replace(
    /<div class="tweet-content media-body">.*?<\/div>/,
    '<div class="tweet-content"></div>'
  );
  const expected = { posts: [], anchors: [id] };
  assert.deepEqual(parseRss(rss(media), account), expected);
  assert.deepEqual(parseHtml(html(empty), account), expected);
});

test('RSS fails on malformed XML, invalid identity, missing evidence and conflicting IDs', () => {
  const valid = rss(item(id));
  for (const input of [
    '<html>challenge</html>',
    rss(''),
    valid.slice(0, -6),
    valid.replace('<rss ', '<!DOCTYPE rss><rss '),
    valid.replace('<rss ', '<html><rss ') + '</html>',
    valid.replace(profile, 'https://other.org/example'),
    valid.replace('with_replies/rss', 'rss'),
    valid.replace('@Example</dc:creator>', '@other</dc:creator>'),
    valid.replace(`>${id}</guid>`, '>1</guid>'),
    valid.replace('/status/', '/bad/'),
    valid.replace('<description>', '<unexpected>').replace('</description>', '</unexpected>'),
  ])
    assert.throws(() => parseRss(input, account));
});

test('HTML handles replies, quotes, thread context, unavailable posts and encoded pagination', () => {
  const pages = html(
    [
      card(pinned).replace(
        '<div class="tweet-body">',
        '<div class="tweet-body"><div class="pinned"></div>'
      ),
      card('2', 'retweet-Example'),
      '<div class="timeline-item unavailable" data-username=""></div>',
      card('3').replaceAll('Example', 'other'),
      card(prior, 'thread thread-first'),
      card(id, 'thread thread-last'),
      loadMore,
    ].join('')
  );
  const parsed = parseHtml(pages, account);
  assert.deepEqual(parsed.posts[0], post);
  assert.deepEqual(
    parsed.posts.map((x) => x.source.postId),
    [id, prior, pinned]
  );
  assert.deepEqual(parsed.anchors, [id]);
  assert.equal(parsed.next, 'v2:abc+12=');
});

test('a blank HTML page requires a valid continuation on the same timeline', () => {
  const blank = html(loadMore.replace('/Example/with_replies?', '?'));
  assert.deepEqual(parseHtml(blank, account), { posts: [], anchors: [], next: 'v2:abc+12=' });
  for (const target of [
    'https://other.org/Example/with_replies?cursor=a',
    '/Other/with_replies?cursor=a',
    '?cursor=',
    '?cursor=a&cursor=b',
  ]) {
    assert.throws(() => parseHtml(blank.replace(/\?cursor=[^"]+/, target), account));
  }
});

test('HTML fails on empty, truncated, mismatched or malformed pages', () => {
  const valid = html(card(id));
  for (const input of [
    html(''),
    '<html>challenge</html>',
    valid.slice(0, -7),
    valid.replace('profile-card-username', 'other'),
    valid.replace(account.authorId, '42'),
    valid.replace('data-username="Example"', 'data-username="other"'),
    valid.replace('tweet-content', 'unavailable'),
    valid.replace('/Example/status/', '//other.org/Example/status/'),
  ])
    assert.throws(() => parseHtml(input, account));
});
