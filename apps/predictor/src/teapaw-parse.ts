import type { PredictorAccount, SourcePost } from '@prediction-club/shared/predictions';
import { load, type CheerioAPI } from 'cheerio';
import { SaxesParser } from 'saxes';

export type FeedPost = SourcePost & { isReply?: boolean };
export type FeedPage = { posts: FeedPost[]; anchors: string[]; next?: string };

const origin = 'https://www.teapaw.org';

function check(value: unknown): asserts value {
  if (!value) throw new Error('Invalid TeaPaw timeline');
}

function status(link: string) {
  const match = /^\/([A-Za-z0-9_]{1,15})\/status\/([1-9]\d{0,18})(?:#m)?$/.exec(link);
  check(match);
  return { handle: match[1].toLowerCase(), postId: match[2] };
}

// RSS rounds off milliseconds. The X ID preserves them, even on an old pin.
export function postedMillis(postId: string) {
  return Number(BigInt(postId) >> 22n) + 1288834974657;
}

function source(account: PredictorAccount, postId: string) {
  const time = postedMillis(postId);
  return {
    authorId: account.authorId,
    handle: account.handle,
    postId,
    postedAt: new Date(time).toISOString(),
  };
}

function clean($: CheerioAPI) {
  $('script, style, noscript, svg').remove();
  $('br').replaceWith(' ');
  $('img.emoji, img.twemoji').each((_, image) => {
    $(image).replaceWith($('<span>').text($(image).attr('alt') ?? ''));
  });
}

const normalize = (s: string) => s.replace(/\s+/g, ' ').trim();

function page(posts: Map<string, SourcePost>, candidates: string[], next?: string): FeedPage {
  // TeaPaw can insert earlier thread context immediately before a newer reply.
  // Only descending IDs establish continuity. Keep the actual posts for dedup.
  const anchors: string[] = [];
  for (const id of candidates.reverse()) {
    if (!anchors.length || BigInt(id) > BigInt(anchors.at(-1)!)) anchors.push(id);
  }
  return {
    posts: [...posts.values()].sort((a, b) =>
      Number(BigInt(b.source.postId) - BigInt(a.source.postId))
    ),
    anchors: anchors.reverse(),
    ...(next ? { next } : {}),
  };
}

function description(markup: string) {
  const $ = load(markup, {}, false);
  clean($);
  // Quote headers, attachments and footer URLs are not the author's words.
  const quoted = $('blockquote').remove();
  check($.root().children('p').length);
  const quote = normalize(
    quoted
      .find('p')
      .map((_, p) => $(p).text())
      .get()
      .join(' ')
  );
  const text = normalize(
    $.root().children('p').first().text() ||
      $.root().children('a[href*="/article/"]').first().text()
  );
  return { text, ...(quote ? { quote } : {}) };
}

export function parseRss(body: string, account: PredictorAccount): FeedPage {
  // Cheerio recovers truncated XML, which could silently advance a checkpoint.
  // Validate the entire feed before extracting any items and reject DTDs.
  const parser = new SaxesParser();
  let depth = 0;
  parser.on('doctype', () => check(false));
  parser.on('opentag', () => check(++depth < 32));
  parser.on('closetag', () => depth--);
  parser.write(body).close();

  const $ = load(body, { xml: true });
  const channel = $.root().children('rss').children('channel');
  const expected = account.handle.toLowerCase();
  const profile = origin + '/' + expected;
  check(channel.length === 1 && channel.children('link').text().trim().toLowerCase() === profile);
  const self = channel.children('atom\\:link[rel="self"]');
  if (self.length) check(self.attr('href')?.toLowerCase() === profile + '/with_replies/rss');
  const items = channel.children('item');
  check(items.length);
  const posts = new Map<string, SourcePost>();
  const candidates: string[] = [];
  for (const element of items.toArray()) {
    const item = $(element);
    const field = (key: string) => {
      const node = item.children(key);
      check(node.length === 1);
      return node.text().trim();
    };
    const title = field('title');
    if (/^(?:Pinned: )?RT @/i.test(title)) continue;
    const link = field('link');
    check(link.startsWith(origin + '/'));
    const { handle, postId } = status(link.slice(origin.length));
    check(field('dc\\:creator').toLowerCase() === '@' + handle);
    if (handle !== expected) continue;
    const guid = item.children('guid').text().trim();
    check(!guid || guid === postId || guid === link);
    const markup = field('description');
    check(markup);
    const content = description(markup);
    if (content.text) posts.set(postId, { source: source(account, postId), ...content });
    if (!/^Pinned: /i.test(title)) candidates.push(postId);
  }
  return page(posts, candidates);
}

function cursor(href: string, handle: string) {
  const path = '/' + handle + '/with_replies';
  const url = new URL(href, origin + path);
  const value = url.searchParams.get('cursor');
  check(
    url.origin === origin &&
      url.pathname.toLowerCase() === path &&
      !url.username &&
      !url.password &&
      !url.hash
  );
  check(url.searchParams.size === 1 && value && /^[!-~]{1,2048}$/.test(value));
  return value;
}

export function parseHtml(body: string, account: PredictorAccount): FeedPage {
  check(/<\/html>\s*$/i.test(body));
  const $ = load(body);
  const expected = account.handle.toLowerCase();
  const profile = $('a.profile-card-username');
  check(profile.length === 1 && profile.attr('href')?.toLowerCase() === '/' + expected);
  check(profile.text().trim().toLowerCase() === '@' + expected);
  const banner = $('.profile-banner img')
    .attr('src')
    ?.match(/\/profile_banners\/(\d+)\//);
  if (banner) check(banner[1] === account.authorId);
  const canonical = $('link[rel="canonical"]').attr('href');
  if (canonical) check(canonical.toLowerCase() === origin + '/' + expected + '/with_replies');
  const timeline = $('.timeline');
  check(timeline.length === 1);
  const more = timeline.children('.show-more:not(.timeline-item)').children('a');
  check(more.length <= 1);
  const next = more.length ? cursor(more.attr('href') ?? '', expected) : undefined;
  const cards = timeline.find('.timeline-item:not(.show-more,.more-replies-thread,.unavailable)');
  check(cards.length || next);
  clean($);
  const posts = new Map<string, SourcePost>();
  const candidates: string[] = [];
  for (const element of cards.toArray()) {
    const card = $(element);
    if (/\bretweet-/.test(card.attr('class') ?? '') || card.find('.retweet-header').length)
      continue;
    const link = card.children('a.tweet-link');
    check(link.length === 1);
    const { handle, postId } = status(link.attr('href') ?? '');
    check(handle === card.attr('data-username')?.toLowerCase());
    if (handle !== expected) continue;
    const tweet = card.children('.tweet-body');
    const content = tweet.children('.tweet-content');
    check(content.length === 1);
    const text = normalize(content.text());
    const quote = normalize(tweet.children('.quote').find('.quote-text').first().text());
    if (text)
      posts.set(postId, { source: source(account, postId), text, ...(quote ? { quote } : {}) });
    if (!card.find('.pinned').length && (!card.hasClass('thread') || card.hasClass('thread-last')))
      candidates.push(postId);
  }
  return page(posts, candidates, next);
}
