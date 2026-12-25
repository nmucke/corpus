import test from 'node:test';
import assert from 'node:assert/strict';
import { SOURCE_KIND_KEYS, TOPIC_KEYS, SOURCE_STATUS_KEYS, LIMITS, normalizeTag, normalizeTags, normalizeUrl, displayHost, detectKind } from '../public/knowledge-catalog.js';

test('the catalog keys match the documented vocabulary', () => {
  assert.deepEqual(SOURCE_KIND_KEYS, ['video', 'podcast', 'article', 'blog_post', 'paper', 'book', 'course', 'other']);
  assert.deepEqual(TOPIC_KEYS, ['training', 'nutrition', 'supplements', 'recovery', 'mobility', 'injury', 'mindset', 'health']);
  assert.deepEqual(SOURCE_STATUS_KEYS, ['unread', 'read', 'archived']);
  assert.equal(LIMITS.tag, 40);
  assert.equal(LIMITS.tags, 20);
});

test('normalizeTag lowercases, hyphenates and drops punctuation it cannot keep', () => {
  assert.equal(normalizeTag('  Creatine Timing '), 'creatine-timing');
  assert.equal(normalizeTag('creatine_mono'), 'creatine-mono');
  assert.equal(normalizeTag('Zone 2 / LISS'), 'zone-2-liss', 'a slash is removed and the runs collapse to one hyphen');
  assert.equal(normalizeTag('vitamin-d3'), 'vitamin-d3');
  assert.equal(normalizeTag('omega+3'), 'omega+3', 'plus is kept');
  assert.equal(normalizeTag('a&w'), 'a&w', 'ampersand is kept');
  assert.equal(normalizeTag('v1.2'), 'v1.2', 'a dot is kept');
  assert.equal(normalizeTag('—'), '', 'a tag with nothing usable left is empty');
  assert.equal(normalizeTag('---'), '');
  assert.equal(normalizeTag(42), '', 'a non-string is not a tag');
  assert.equal(normalizeTag(null), '');
  assert.equal(normalizeTag('Ümlaut Träning'), 'ümlaut-träning', 'letters outside ASCII survive');
  assert.equal(normalizeTag('x'.repeat(60)).length, LIMITS.tag, 'a long tag is cut to the limit');
});

test('normalizeTags drops empties and duplicates, keeps order, and caps the list', () => {
  assert.deepEqual(normalizeTags(['Creatine', 'creatine', ' TIMING ', '!!', 'sleep']), ['creatine', 'timing', 'sleep']);
  assert.deepEqual(normalizeTags('creatine, timing , creatine'), ['creatine', 'timing'], 'a comma-separated string is accepted');
  assert.deepEqual(normalizeTags(''), []);
  assert.deepEqual(normalizeTags(null), []);
  assert.deepEqual(normalizeTags({ a: 1 }), [], 'anything else is no tags at all');
  assert.equal(normalizeTags(Array.from({ length: 30 }, (unused, index) => `tag${index}`)).length, LIMITS.tags);
});

test('normalizeUrl is the dedupe key two links share', () => {
  assert.equal(normalizeUrl('https://www.Example.com/Post/'), 'example.com/Post', 'the host lowercases, www and the trailing slash go');
  assert.equal(normalizeUrl('https://example.com/post?utm_source=x&utm_medium=y'), 'example.com/post');
  assert.equal(normalizeUrl('https://example.com/post?fbclid=abc&page=2'), 'example.com/post?page=2', 'a real query param stays');
  assert.equal(normalizeUrl('https://example.com/post#section'), 'example.com/post', 'the fragment is not part of the link');
  assert.equal(normalizeUrl('https://example.com/post?b=2&a=1'), normalizeUrl('https://example.com/post?a=1&b=2'), 'query order does not make a second link');
  assert.equal(normalizeUrl('http://example.com/post'), 'example.com/post', 'http and https share a key');

  const youtube = 'youtube:dQw4w9WgXcQ';
  for (const link of [
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://youtu.be/dQw4w9WgXcQ',
    'https://youtu.be/dQw4w9WgXcQ?si=share-token',
    'https://m.youtube.com/watch?v=dQw4w9WgXcQ&feature=share',
    'https://www.youtube.com/shorts/dQw4w9WgXcQ',
    'https://www.youtube.com/embed/dQw4w9WgXcQ',
  ]) assert.equal(normalizeUrl(link), youtube, link);
  assert.equal(normalizeUrl('https://www.youtube.com/@channel'), 'youtube.com/@channel', 'a channel page is not a video');

  for (const value of ['', '   ', 'not a url', 'ftp://example.com/x', 'javascript:alert(1)', 'mailto:me@example.com', null, 42]) {
    assert.equal(normalizeUrl(value), null, String(value));
  }
});

test('displayHost and detectKind read a link the way the card does', () => {
  assert.equal(displayHost('https://www.youtube.com/watch?v=x'), 'youtube.com');
  assert.equal(displayHost('http://Example.COM/post'), 'example.com');
  assert.equal(displayHost('nonsense'), '');
  assert.equal(displayHost(null), '');

  assert.equal(detectKind('https://www.youtube.com/watch?v=x'), 'video');
  assert.equal(detectKind('https://youtu.be/x'), 'video');
  assert.equal(detectKind('https://vimeo.com/12345'), 'video');
  assert.equal(detectKind('https://open.spotify.com/episode/abc'), 'podcast');
  assert.equal(detectKind('https://open.spotify.com/track/abc'), 'article', 'only an episode is a podcast');
  assert.equal(detectKind('https://podcasts.apple.com/us/podcast/x'), 'podcast');
  assert.equal(detectKind('https://overcast.fm/+abc'), 'podcast');
  assert.equal(detectKind('https://doi.org/10.1000/x'), 'paper');
  assert.equal(detectKind('https://pubmed.ncbi.nlm.nih.gov/123456/'), 'paper');
  assert.equal(detectKind('https://www.nature.com/articles/s41586'), 'paper');
  assert.equal(detectKind('https://www.nature.com/news/x'), 'article', 'only nature.com/articles is a paper');
  assert.equal(detectKind('https://someone.substack.com/p/post'), 'blog_post', 'a subdomain matches too');
  assert.equal(detectKind('https://medium.com/@someone/post'), 'blog_post');
  assert.equal(detectKind('https://example.com/post'), 'article', 'anything else is an article');
  assert.equal(detectKind('not a url'), null);
  assert.equal(detectKind(''), null);
});
