import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SORT_KEYS,
  filterSources,
  orderTopics,
  queueStats,
  ratingText,
  sortSources,
  summaryPreview,
  tagCounts,
  topicCounts,
} from '../public/knowledge-filters.js';
import { TOPIC_KEYS } from '../public/knowledge-catalog.js';

/** A public source row, exactly the shape every read returns. */
function source(overrides = {}) {
  return {
    id: 'k1',
    kind: 'video',
    title: 'Creatine, explained',
    url: 'https://example.com/creatine',
    host: 'example.com',
    creator: 'Dr Ada Lindqvist',
    published_on: '2026-03-04',
    duration_minutes: 22,
    topics: ['supplements'],
    tags: ['creatine'],
    summary: '',
    summary_by: null,
    notes: '',
    rating: null,
    status: 'unread',
    read_at: null,
    has_content: false,
    content_chars: 0,
    created_at: '2026-03-05T10:00:00.000Z',
    updated_at: '2026-03-05T10:00:00.000Z',
    ...overrides,
  };
}

const unread = source();
const read = source({
  id: 'k2',
  kind: 'podcast',
  title: 'Sleep and recovery',
  host: 'podcasts.example.com',
  creator: 'The Long Game',
  topics: ['recovery', 'health'],
  tags: ['sleep', 'deload'],
  summary: 'Sleep debt blunts strength gains within a week.',
  summary_by: 'user',
  rating: 4,
  status: 'read',
  read_at: '2026-03-20T20:00:00.000Z',
  duration_minutes: 58,
  published_on: '2026-02-01',
  created_at: '2026-03-01T10:00:00.000Z',
});
const archived = source({
  id: 'k3',
  kind: 'article',
  title: 'Zone 2 for lifters',
  creator: 'Mira Oyelaran',
  topics: ['training'],
  tags: ['cardio', 'creatine'],
  status: 'archived',
  rating: 2,
  duration_minutes: null,
  published_on: null,
  created_at: '2026-02-01T10:00:00.000Z',
});
const library = [unread, read, archived];
const ids = (rows) => rows.map((row) => row.id);

/* ------------------------------------------------------------ filterSources */

test('filterSources defaults to unread and read, never archived', () => {
  assert.deepEqual(ids(filterSources(library)), ['k1', 'k2']);
  assert.deepEqual(ids(filterSources(library, {})), ['k1', 'k2']);
  assert.deepEqual(ids(filterSources(library, { status: '' })), ['k1', 'k2']);
});

test('filterSources status selects one bucket, and `all` selects every bucket', () => {
  assert.deepEqual(ids(filterSources(library, { status: 'unread' })), ['k1']);
  assert.deepEqual(ids(filterSources(library, { status: 'read' })), ['k2']);
  assert.deepEqual(ids(filterSources(library, { status: 'archived' })), ['k3']);
  assert.deepEqual(ids(filterSources(library, { status: 'all' })), ['k1', 'k2', 'k3']);
});

test('filterSources narrows by kind, topic and tag', () => {
  assert.deepEqual(ids(filterSources(library, { kind: 'podcast' })), ['k2']);
  assert.deepEqual(ids(filterSources(library, { topic: 'recovery' })), ['k2']);
  assert.deepEqual(ids(filterSources(library, { topic: 'training', status: 'all' })), ['k3']);
  assert.deepEqual(ids(filterSources(library, { tag: 'creatine', status: 'all' })), ['k1', 'k3']);
  // A tag is matched whole and case-insensitively, never as a substring.
  assert.deepEqual(ids(filterSources(library, { tag: 'CREATINE' })), ['k1']);
  assert.deepEqual(ids(filterSources(library, { tag: 'creat' })), []);
});

test('filterSources requires every query term, across every searchable field', () => {
  assert.deepEqual(ids(filterSources(library, { query: 'creatine' })), ['k1']);
  // Title term + creator term, and the order of the terms does not matter.
  assert.deepEqual(ids(filterSources(library, { query: 'sleep long' })), ['k2']);
  assert.deepEqual(ids(filterSources(library, { query: 'long sleep' })), ['k2']);
  assert.deepEqual(ids(filterSources(library, { query: 'sleep creatine' })), []);
  // Host, summary, notes, tags and topic keys are all part of the haystack.
  assert.deepEqual(ids(filterSources(library, { query: 'podcasts.example.com' })), ['k2']);
  assert.deepEqual(ids(filterSources(library, { query: 'strength gains' })), ['k2']);
  assert.deepEqual(ids(filterSources(library, { query: 'deload' })), ['k2']);
  assert.deepEqual(ids(filterSources(library, { query: 'supplements' })), ['k1']);
  assert.deepEqual(ids(filterSources(library, { query: 'takeaway', status: 'all' })), []);
  assert.deepEqual(
    ids(filterSources([source({ notes: 'My own takeaway' })], { query: 'takeaway' })),
    ['k1'],
  );
  // Whitespace-only and empty queries match everything in the bucket.
  assert.deepEqual(ids(filterSources(library, { query: '   ' })), ['k1', 'k2']);
  assert.deepEqual(ids(filterSources(library, { query: 'CREATINE' })), ['k1']);
});

test('filterSources combines every criterion and survives ragged input', () => {
  assert.deepEqual(ids(filterSources(library, { query: 'zone', topic: 'training', status: 'all' })), ['k3']);
  assert.deepEqual(ids(filterSources(library, { query: 'zone', kind: 'podcast', status: 'all' })), []);
  assert.deepEqual(filterSources(null), []);
  assert.deepEqual(filterSources(undefined, { query: 'x' }), []);
  assert.deepEqual(ids(filterSources([null, unread, undefined])), ['k1']);
  // A row without tags or topics is filtered, not thrown on.
  const bare = { id: 'k4', title: 'Bare', status: 'unread' };
  assert.deepEqual(ids(filterSources([bare], { query: 'bare' })), ['k4']);
  assert.deepEqual(ids(filterSources([bare], { tag: 'creatine' })), []);
  assert.deepEqual(ids(filterSources([bare], { topic: 'training' })), []);
});

/* -------------------------------------------------------------- sortSources */

test('SORT_KEYS names every sort the Library offers', () => {
  assert.deepEqual(SORT_KEYS, ['added', 'published', 'title', 'rating', 'duration']);
});

test('sortSources copies rather than sorting in place, and falls back to `added`', () => {
  const input = [read, unread, archived];
  const sorted = sortSources(input, 'title');
  assert.notEqual(sorted, input);
  assert.deepEqual(ids(input), ['k2', 'k1', 'k3']);
  assert.deepEqual(ids(sortSources(library, 'nonsense')), ids(sortSources(library, 'added')));
  assert.deepEqual(ids(sortSources(library)), ['k1', 'k2', 'k3']);
  assert.deepEqual(sortSources(null), []);
});

test('sortSources orders by added, title, published, rating and duration', () => {
  assert.deepEqual(ids(sortSources(library, 'added')), ['k1', 'k2', 'k3']);
  assert.deepEqual(ids(sortSources(library, 'title')), ['k1', 'k2', 'k3']);
  // `published` is "Recently published": newest first, undated last.
  assert.deepEqual(ids(sortSources(library, 'published')), ['k1', 'k2', 'k3']);
  assert.deepEqual(
    ids(sortSources([source({ id: 'p1', published_on: '2019-05-05' }), source({ id: 'p2', published_on: '2026-05-05' })], 'published')),
    ['p2', 'p1'],
  );
  assert.deepEqual(ids(sortSources(library, 'rating')), ['k2', 'k3', 'k1']);
  assert.deepEqual(ids(sortSources(library, 'duration')), ['k1', 'k2', 'k3']);
  // Title sorting ignores case, so a lowercase title does not sort after Z.
  const lower = [source({ id: 'a', title: 'zebra' }), source({ id: 'b', title: 'Apple' })];
  assert.deepEqual(ids(sortSources(lower, 'title')), ['b', 'a']);
});

test('sortSources puts absent values last in every sort that can have them', () => {
  const noDate = source({ id: 'n1', published_on: null, created_at: '2026-09-09T00:00:00.000Z' });
  const dated = source({ id: 'n2', published_on: '2020-01-01', created_at: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(ids(sortSources([noDate, dated], 'published')), ['n2', 'n1']);

  const noRating = source({ id: 'r1', rating: null, created_at: '2026-09-09T00:00:00.000Z' });
  const rated = source({ id: 'r2', rating: 1, created_at: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(ids(sortSources([noRating, rated], 'rating')), ['r2', 'r1']);

  const noDuration = source({ id: 'd1', duration_minutes: null, created_at: '2026-09-09T00:00:00.000Z' });
  const long = source({ id: 'd2', duration_minutes: 900, created_at: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(ids(sortSources([noDuration, long], 'duration')), ['d2', 'd1']);

  // Two absent values fall back to `added` rather than to input order.
  const older = source({ id: 'z1', rating: null, created_at: '2026-01-01T00:00:00.000Z' });
  const newer = source({ id: 'z2', rating: null, created_at: '2026-08-01T00:00:00.000Z' });
  assert.deepEqual(ids(sortSources([older, newer], 'rating')), ['z2', 'z1']);
});

test('sortSources breaks ties by id so the order never wobbles between renders', () => {
  const a = source({ id: 'b', created_at: '2026-01-01T00:00:00.000Z' });
  const b = source({ id: 'a', created_at: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(ids(sortSources([a, b], 'added')), ['a', 'b']);
  assert.deepEqual(ids(sortSources([b, a], 'added')), ['a', 'b']);
});

/* ------------------------------------------------------- counts and ordering */

test('tagCounts ranks by use, then alphabetically', () => {
  assert.deepEqual(tagCounts(library), [
    { tag: 'creatine', count: 2 },
    { tag: 'cardio', count: 1 },
    { tag: 'deload', count: 1 },
    { tag: 'sleep', count: 1 },
  ]);
  assert.deepEqual(tagCounts([]), []);
  assert.deepEqual(tagCounts(null), []);
  assert.deepEqual(tagCounts([source({ tags: undefined })]), []);
});

test('topicCounts lists every catalog topic in order, even at zero', () => {
  const counts = topicCounts(library);
  assert.deepEqual(counts.map((entry) => entry.topic), TOPIC_KEYS);
  const byTopic = Object.fromEntries(counts.map((entry) => [entry.topic, entry.count]));
  assert.equal(byTopic.supplements, 1);
  assert.equal(byTopic.recovery, 1);
  assert.equal(byTopic.health, 1);
  assert.equal(byTopic.training, 1);
  assert.equal(byTopic.mobility, 0);
  assert.equal(byTopic.nutrition, 0);
  assert.deepEqual(topicCounts([]).every((entry) => entry.count === 0), true);
  assert.equal(topicCounts(null).length, TOPIC_KEYS.length);
});

test('orderTopics returns catalog order, de-duplicated, unknown keys dropped', () => {
  assert.deepEqual(orderTopics(['health', 'training', 'nutrition']), ['training', 'nutrition', 'health']);
  assert.deepEqual(orderTopics(['injury', 'injury']), ['injury']);
  assert.deepEqual(orderTopics(['training', 'made-up']), ['training']);
  assert.deepEqual(orderTopics([]), []);
  assert.deepEqual(orderTopics(null), []);
  assert.deepEqual(orderTopics('training'), []);
});

/* --------------------------------------------------------------- queueStats */

test('queueStats counts unread sources, their minutes and the gaps', () => {
  const stats = queueStats(library, '2026-03-25');
  assert.equal(stats.unread, 1);
  assert.equal(stats.minutes, 22);
  assert.equal(stats.unknownDurations, 0);

  const wider = queueStats([
    source({ id: 'a', duration_minutes: 30 }),
    source({ id: 'b', duration_minutes: null }),
    source({ id: 'c', duration_minutes: 0 }),
    read,
  ], '2026-03-25');
  assert.equal(wider.unread, 3);
  assert.equal(wider.minutes, 30);
  // A zero or absent duration is a gap, not a zero-minute source.
  assert.equal(wider.unknownDurations, 2);
});

test('queueStats counts reads in the calendar month of today only', () => {
  // `read_at` is an instant; the month is read in the laptop's calendar, which
  // is the same calendar `today` is expressed in.
  const local = (month, day, hour = 12) => new Date(2026, month - 1, day, hour).toISOString();
  const rows = [
    source({ id: 'a', status: 'read', read_at: local(3, 2) }),
    source({ id: 'b', status: 'read', read_at: local(3, 31, 23) }),
    source({ id: 'c', status: 'read', read_at: local(2, 28) }),
    source({ id: 'd', status: 'read', read_at: 'not a date' }),
    source({ id: 'e', status: 'read', read_at: null }),
  ];
  assert.equal(queueStats(rows, '2026-03-25').readThisMonth, 2);
  assert.equal(queueStats(rows, '2026-02-01').readThisMonth, 1);
  assert.equal(queueStats(rows, '2026-04-01').readThisMonth, 0);
  // An archived source that was read still counts towards the month.
  assert.equal(queueStats([source({ status: 'archived', read_at: local(3, 3) })], '2026-03-09').readThisMonth, 1);
});

test('queueStats survives no sources and no today', () => {
  assert.deepEqual(queueStats([], '2026-03-25'), { unread: 0, minutes: 0, unknownDurations: 0, readThisMonth: 0 });
  assert.deepEqual(queueStats(null, '2026-03-25'), { unread: 0, minutes: 0, unknownDurations: 0, readThisMonth: 0 });
  assert.equal(queueStats(library, null).readThisMonth, 0);
  assert.equal(queueStats(library, null).unread, 1);
  assert.deepEqual(queueStats([null, undefined, unread], '2026-03-25').unread, 1);
});

/* ------------------------------------------------------------ summaryPreview */

test('summaryPreview returns the first paragraph as plain text', () => {
  assert.equal(summaryPreview({ summary: 'One line.' }), 'One line.');
  assert.equal(summaryPreview({ summary: 'First para.\n\nSecond para.' }), 'First para.');
  // Soft wraps inside a paragraph collapse to single spaces.
  assert.equal(summaryPreview({ summary: 'Wrapped\nover\ntwo lines.' }), 'Wrapped over two lines.');
  assert.equal(summaryPreview({ summary: '   ' }), '');
  assert.equal(summaryPreview({ summary: '' }), '');
  assert.equal(summaryPreview({}), '');
  assert.equal(summaryPreview(null), '');
});

test('summaryPreview skips a leading heading and reads a list as prose', () => {
  assert.equal(summaryPreview({ summary: '# Takeaways\n\nCreatine works.' }), 'Creatine works.');
  assert.equal(summaryPreview({ summary: '### Small heading\nRight below it.' }), 'Right below it.');
  assert.equal(summaryPreview({ summary: '- One\n- Two\n- Three' }), 'One Two Three');
  assert.equal(summaryPreview({ summary: '1. First\n2. Second' }), 'First Second');
  assert.equal(summaryPreview({ summary: '* Starred' }), 'Starred');
});

test('summaryPreview strips Markdown marks, links and images', () => {
  assert.equal(summaryPreview({ summary: '**Bold** and _italic_ and `code`.' }), 'Bold and italic and code.');
  assert.equal(summaryPreview({ summary: 'See [the study](https://example.com/x).' }), 'See the study.');
  assert.equal(summaryPreview({ summary: 'An ![alt text](https://example.com/i.png) image.' }), 'An alt text image.');
  assert.equal(summaryPreview({ summary: '> Quoted claim.' }), 'Quoted claim.');
  assert.equal(summaryPreview({ summary: '~~struck~~ through' }), 'struck through');
});

test('summaryPreview cuts at a word boundary and marks the cut', () => {
  const long = `${'word '.repeat(60)}end.`;
  const preview = summaryPreview(long ? { summary: long } : null);
  assert.ok(preview.length <= 221, `preview was ${preview.length} characters`);
  assert.ok(preview.endsWith('…'));
  assert.ok(!preview.slice(0, -1).endsWith(' '), 'no space is left before the ellipsis');
  assert.equal(preview.startsWith('word word'), true);

  assert.equal(summaryPreview({ summary: 'abcdefghij' }, 10), 'abcdefghij');
  assert.equal(summaryPreview({ summary: 'abcdefghijk' }, 10), 'abcdefghij…');
  assert.equal(summaryPreview({ summary: 'one two three four' }, 11), 'one two…');
  // A cut that would leave less than 60% of the budget is taken mid-word instead.
  assert.equal(summaryPreview({ summary: 'ab cdefghijklmnop' }, 10), 'ab cdefghi…');
});

/* ---------------------------------------------------------------- ratingText */

test('ratingText draws filled and empty stars, and nothing without a rating', () => {
  assert.equal(ratingText(1), '★☆☆☆☆');
  assert.equal(ratingText(3), '★★★☆☆');
  assert.equal(ratingText(4), '★★★★☆');
  assert.equal(ratingText(5), '★★★★★');
  assert.equal(ratingText(null), '');
  assert.equal(ratingText(undefined), '');
  assert.equal(ratingText(0), '');
  assert.equal(ratingText(6), '');
  assert.equal(ratingText(-1), '');
  assert.equal(ratingText(3.5), '');
  assert.equal(ratingText('4'), '');
  assert.equal([...ratingText(2)].length, 5);
});
