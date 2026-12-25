import test from 'node:test';
import assert from 'node:assert/strict';
import { isFetchableUrl, oembedEndpoint, parseIsoDuration, parseHtmlMetadata, lookupUrl } from '../server/knowledge-lookup.js';

// A fetch stub that answers by URL prefix and records what was asked for; an
// unlisted URL rejects, the way an unreachable host does.
function stubFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    for (const [prefix, respond] of Object.entries(routes)) {
      if (String(url).startsWith(prefix)) return typeof respond === 'function' ? respond(String(url)) : respond();
    }
    throw new TypeError('fetch failed');
  };
  return { fetchImpl, calls };
}

const html = (body, init) => new Response(body, { headers: { 'content-type': 'text/html' }, ...init });
const jsonResponse = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

test('isFetchableUrl keeps the lookup on the public web', () => {
  for (const url of ['https://example.com/post', 'http://example.com', 'https://sub.example.co.uk/a/b?c=1']) {
    assert.equal(isFetchableUrl(url), true, url);
  }
  for (const url of [
    'http://localhost:3210/api/state',
    'http://LOCALHOST/x',
    'http://corpus.local/x',
    'http://db.internal/x',
    'http://127.0.0.1/x',
    'http://127.5.5.5/x',
    'http://10.0.0.4/x',
    'http://172.16.3.9/x',
    'http://172.31.255.1/x',
    'http://192.168.1.1/x',
    'http://169.254.169.254/latest/meta-data',
    'http://0.0.0.0/x',
    'http://[::1]/x',
    'http://[fd00::1]/x',
    'http://[fe80::1]/x',
    'http://[::ffff:127.0.0.1]/x',
    'ftp://example.com/x',
    'javascript:alert(1)',
    'not a url',
    '',
    null,
  ]) assert.equal(isFetchableUrl(url), false, String(url));
  assert.equal(isFetchableUrl('http://172.32.0.1/x'), true, '172.32 is outside the private block');
});

test('oembedEndpoint covers the sites that describe themselves', () => {
  assert.equal(oembedEndpoint('https://www.youtube.com/watch?v=abc'), `https://www.youtube.com/oembed?url=${encodeURIComponent('https://www.youtube.com/watch?v=abc')}&format=json`);
  assert.ok(oembedEndpoint('https://youtu.be/abc').startsWith('https://www.youtube.com/oembed?'));
  assert.ok(oembedEndpoint('https://vimeo.com/12345').startsWith('https://vimeo.com/api/oembed.json?'));
  assert.ok(oembedEndpoint('https://open.spotify.com/episode/abc').startsWith('https://open.spotify.com/oembed?'));
  assert.equal(oembedEndpoint('https://open.spotify.com/track/abc'), null, 'only an episode');
  assert.equal(oembedEndpoint('https://example.com/post'), null);
  assert.equal(oembedEndpoint('nonsense'), null);
});

test('parseIsoDuration rounds a part minute up', () => {
  assert.equal(parseIsoDuration('PT1H2M3S'), 63);
  assert.equal(parseIsoDuration('PT42M'), 42);
  assert.equal(parseIsoDuration('PT90S'), 2, 'ninety seconds is two minutes of listening');
  assert.equal(parseIsoDuration('PT2H'), 120);
  assert.equal(parseIsoDuration('P1DT30M'), 1470);
  assert.equal(parseIsoDuration('PT0S'), null);
  for (const value of ['', 'nonsense', '1H2M', 'P', null, 42]) assert.equal(parseIsoDuration(value), null, String(value));
});

test('parseHtmlMetadata reads og tags and JSON-LD and decodes entities', () => {
  const page = `<!doctype html><html><head>
    <title>Fallback &amp; ignored</title>
    <meta property="og:title" content="Creatine &amp; Timing &#8212; What the Data Says">
    <meta name="author" content="Dr. Jane Do&#39;e">
    <meta property="og:site_name" content="Example Health">
    <script type="application/ld+json">{"@type":"Article","datePublished":"2026-03-04T08:30:00Z","author":{"name":"Someone Else"}}</script>
  </head><body>...</body></html>`;
  const meta = parseHtmlMetadata(page, 'https://example.com/post');
  assert.equal(meta.title, 'Creatine & Timing — What the Data Says', 'og:title wins over <title> and entities are decoded');
  assert.equal(meta.creator, "Dr. Jane Do'e", 'a byline beats the site name and the JSON-LD author');
  assert.equal(meta.published_on, '2026-03-04', 'JSON-LD datePublished becomes a civil date');
  assert.equal(meta.duration_minutes, null, 'an article has no duration');

  const siteOnly = parseHtmlMetadata('<html><head><title>Plain page</title><meta property="og:site_name" content="Example Health"></head></html>');
  assert.equal(siteOnly.title, 'Plain page', 'the <title> is the fallback');
  assert.equal(siteOnly.creator, 'Example Health', 'the site name is the last resort');

  const articleTime = parseHtmlMetadata('<meta property="article:published_time" content="2025-11-02T10:00:00+01:00"><meta property="article:author" content="A Writer">');
  assert.deepEqual([articleTime.published_on, articleTime.creator], ['2025-11-02', 'A Writer']);

  const empty = parseHtmlMetadata('<html><body>nothing here</body></html>');
  assert.deepEqual(empty, { title: null, creator: null, published_on: null, duration_minutes: null, url: null });
  assert.deepEqual(parseHtmlMetadata(null), { title: null, creator: null, published_on: null, duration_minutes: null, url: null });
});

test('parseHtmlMetadata reads a YouTube page duration from itemprop or lengthSeconds', () => {
  const itemprop = `<html><head><meta itemprop="name" content="Zone 2 Explained"><meta itemprop="duration" content="PT1H12M30S"><meta itemprop="datePublished" content="2026-01-15"></head></html>`;
  const fromItemprop = parseHtmlMetadata(itemprop, 'https://www.youtube.com/watch?v=abc');
  assert.deepEqual([fromItemprop.title, fromItemprop.duration_minutes, fromItemprop.published_on], ['Zone 2 Explained', 73, '2026-01-15']);

  const player = `<html><head><title>Zone 2 - YouTube</title></head><body><script>var ytInitialPlayerResponse = {"videoDetails":{"lengthSeconds":"3605","author":"Some Channel"}};</script></body></html>`;
  const fromPlayer = parseHtmlMetadata(player, 'https://www.youtube.com/watch?v=abc');
  assert.equal(fromPlayer.duration_minutes, 61, '3605 seconds rounds up to 61 minutes');

  const ogSeconds = parseHtmlMetadata('<meta property="og:video:duration" content="600">');
  assert.equal(ogSeconds.duration_minutes, 10);
});

test('lookupUrl prefers oEmbed and fills the rest from the page', async () => {
  const watch = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
  const { fetchImpl, calls } = stubFetch({
    'https://www.youtube.com/oembed': () => jsonResponse({ title: 'Creatine &amp; Timing', author_name: 'Example Channel', provider_name: 'YouTube' }),
    [watch]: () => html('<html><head><meta itemprop="duration" content="PT18M20S"><meta itemprop="datePublished" content="2026-02-09"><meta property="og:title" content="Ignored, oEmbed answered"></head></html>'),
  });
  const result = await lookupUrl(watch, { fetchImpl });
  assert.deepEqual(result, {
    url: watch,
    host: 'youtube.com',
    kind: 'video',
    title: 'Creatine & Timing',
    creator: 'Example Channel',
    published_on: '2026-02-09',
    duration_minutes: 19,
    via: 'oembed',
  });
  const pageCall = calls.find((call) => call.url === watch);
  assert.match(pageCall.options.headers.accept, /text\/html/);
  assert.match(pageCall.options.headers['user-agent'], /Corpus/);
  assert.equal(pageCall.options.redirect, 'follow');
  assert.ok(pageCall.options.signal instanceof AbortSignal, 'every request carries a timeout signal');
});

test('lookupUrl falls back to the page, and to nothing at all', async () => {
  const article = 'https://example.com/creatine';
  const page = await lookupUrl(article, {
    fetchImpl: stubFetch({ [article]: () => html('<html><head><title>Creatine, revisited</title><meta name="author" content="A Writer"></head></html>') }).fetchImpl,
  });
  assert.deepEqual([page.via, page.kind, page.title, page.creator, page.duration_minutes], ['page', 'article', 'Creatine, revisited', 'A Writer', null]);

  // Every step failing is an empty answer, never a thrown request.
  const dead = await lookupUrl(article, { fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  assert.deepEqual(dead, { url: `${article}`, host: 'example.com', kind: 'article', title: null, creator: null, published_on: null, duration_minutes: null, via: 'none' });

  const notFound = await lookupUrl(article, { fetchImpl: async () => new Response('nope', { status: 404 }) });
  assert.equal(notFound.via, 'none');

  const blank = await lookupUrl(article, { fetchImpl: async () => html('<html><body>nothing</body></html>') });
  assert.equal(blank.via, 'none', 'a page that says nothing is no better than no page');

  // A broken oEmbed body must not stop the page read that follows it.
  const watch = 'https://www.youtube.com/watch?v=abc12345678';
  const mixed = await lookupUrl(watch, {
    fetchImpl: stubFetch({
      'https://www.youtube.com/oembed': () => new Response('<html>not json</html>'),
      [watch]: () => html('<html><head><meta itemprop="name" content="Recovered"></head></html>'),
    }).fetchImpl,
  });
  assert.deepEqual([mixed.via, mixed.title], ['page', 'Recovered']);
});

test('lookupUrl throws only for a link Corpus must not fetch', async () => {
  for (const url of ['', 'not a url', 'ftp://example.com/x', 'javascript:alert(1)', null]) {
    await assert.rejects(lookupUrl(url, { fetchImpl: async () => { throw new Error('never called'); } }), { code: 'validation' }, String(url));
  }
  for (const url of ['http://127.0.0.1:3210/api/state', 'http://localhost/x', 'http://169.254.169.254/latest/meta-data', 'http://192.168.0.1/']) {
    await assert.rejects(lookupUrl(url, { fetchImpl: async () => { throw new Error('never called'); } }), { code: 'validation' }, url);
  }
});

test('lookupUrl reads at most a megabyte of a page', async () => {
  const article = 'https://example.com/huge';
  const body = `<html><head><title>Early title</title></head><body>${'x'.repeat(1024 * 1024)}<meta property="og:title" content="Beyond the cap"></body></html>`;
  assert.ok(body.length > 1024 * 1024);
  const result = await lookupUrl(article, { fetchImpl: async () => html(body) });
  assert.equal(result.title, 'Early title', 'a tag past the cap is never parsed');

  // The same cap applies when the body arrives as a stream in many chunks.
  const chunk = new TextEncoder().encode('y'.repeat(64 * 1024));
  let released = false;
  const stream = new ReadableStream({
    pull(controller) { controller.enqueue(chunk); },
    cancel() { released = true; },
  });
  const streamed = await lookupUrl(article, {
    fetchImpl: async () => new Response(stream, { headers: { 'content-type': 'text/html' } }),
  });
  assert.equal(streamed.via, 'none', 'an endless body yields nothing rather than hanging');
  assert.equal(released, true, 'and the response is released at the cap');
});
