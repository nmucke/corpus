// Pure helpers for the Knowledge module, shared by the browser views, the
// service search and the assistant search tool so every surface agrees on
// what a query matches and how a list is ordered. No DOM, no clock other than
// the `today` argument.
import { TOPIC_KEYS } from './knowledge-catalog.js';

const TOPIC_ORDER = new Map(TOPIC_KEYS.map((key, index) => [key, index]));

function lower(value) { return String(value ?? '').toLowerCase(); }

/** The fields a search term may match, joined once per source. */
function haystack(source) {
  return [source.title, source.creator, source.host, source.summary, source.notes, ...(source.tags ?? []), ...(source.topics ?? [])]
    .map(lower)
    .join('\n');
}

/**
 * `status` follows the Library filter: `''` (unread + read), `unread`, `read`,
 * `archived`, or `all`. Every whitespace-separated term of `query` must match
 * the title, creator, host, summary, notes, a tag or a topic key.
 */
export function filterSources(sources, { query = '', topic = '', kind = '', status = '', tag = '' } = {}) {
  const terms = lower(query).split(/\s+/).filter(Boolean);
  const wantedTag = lower(tag);
  return (Array.isArray(sources) ? sources : []).filter((source) => {
    if (!source) return false;
    if (status === '' ? source.status === 'archived' : status !== 'all' && source.status !== status) return false;
    if (kind && source.kind !== kind) return false;
    if (topic && !(source.topics ?? []).includes(topic)) return false;
    if (wantedTag && !(source.tags ?? []).some((item) => lower(item) === wantedTag)) return false;
    if (!terms.length) return true;
    const text = haystack(source);
    return terms.every((term) => text.includes(term));
  });
}

const SORTS = {
  added: (a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')) || String(a.id).localeCompare(String(b.id)),
  published: (a, b) => nullsLast(a.published_on, b.published_on, (x, y) => String(y).localeCompare(String(x))) || SORTS.added(a, b),
  title: (a, b) => String(a.title ?? '').localeCompare(String(b.title ?? ''), undefined, { sensitivity: 'base' }) || SORTS.added(a, b),
  rating: (a, b) => nullsLast(a.rating, b.rating, (x, y) => y - x) || SORTS.added(a, b),
  duration: (a, b) => nullsLast(a.duration_minutes, b.duration_minutes, (x, y) => x - y) || SORTS.added(a, b),
};

// `compare(x, y)` runs only when both are present; an absent value sorts last.
function nullsLast(a, b, compare) {
  const aMissing = a == null; const bMissing = b == null;
  if (aMissing && bMissing) return 0;
  if (aMissing) return 1;
  if (bMissing) return -1;
  return compare(a, b);
}

export const SORT_KEYS = Object.keys(SORTS);

/** A new array, sorted by `added` (newest first), `published`, `title`, `rating` or `duration` (shortest first). */
export function sortSources(sources, key = 'added') {
  const compare = SORTS[key] ?? SORTS.added;
  return [...(Array.isArray(sources) ? sources : [])].sort(compare);
}

function counts(sources, pick) {
  const map = new Map();
  for (const source of Array.isArray(sources) ? sources : []) {
    for (const value of pick(source) ?? []) map.set(value, (map.get(value) ?? 0) + 1);
  }
  return map;
}

/** `[{ tag, count }]`, most used first, then alphabetical. */
export function tagCounts(sources) {
  return [...counts(sources, (source) => source.tags).entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

/** `[{ topic, count }]` in catalog order, every topic present even at zero. */
export function topicCounts(sources) {
  const map = counts(sources, (source) => source.topics);
  return TOPIC_KEYS.map((topic) => ({ topic, count: map.get(topic) ?? 0 }));
}

/** Sort topic keys into catalog order, dropping unknown ones. */
export function orderTopics(topics) {
  return [...new Set(Array.isArray(topics) ? topics : [])]
    .filter((topic) => TOPIC_ORDER.has(topic))
    .sort((a, b) => TOPIC_ORDER.get(a) - TOPIC_ORDER.get(b));
}

/**
 * What the Queue page reports: unread sources, the minutes they add up to,
 * how many of them have no duration, and how many sources were first read in
 * the calendar month of `today` (a `YYYY-MM-DD` civil date).
 */
export function queueStats(sources, today) {
  const month = typeof today === 'string' ? today.slice(0, 7) : '';
  let unread = 0; let minutes = 0; let unknownDurations = 0; let readThisMonth = 0;
  for (const source of Array.isArray(sources) ? sources : []) {
    if (source?.status === 'unread') {
      unread += 1;
      if (Number.isFinite(source.duration_minutes) && source.duration_minutes > 0) minutes += source.duration_minutes;
      else unknownDurations += 1;
    }
    if (month && typeof source?.read_at === 'string' && localMonth(source.read_at) === month) readThisMonth += 1;
  }
  return { unread, minutes, unknownDurations, readThisMonth };
}

// The month of an ISO instant in the laptop's calendar, matching `today`.
function localMonth(instant) {
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

/**
 * The first paragraph of the summary as plain text, Markdown marks stripped,
 * cut at a word boundary with an ellipsis. `''` when there is no summary.
 */
export function summaryPreview(source, max = 220) {
  const summary = String(source?.summary ?? '').trim();
  if (!summary) return '';
  // A heading is a label, not the summary: the first block of prose wins.
  const blocks = summary.split(/\n\s*\n/).map((block) => block.replace(/^#{1,6}\s+.*$/gm, '').trim()).filter(Boolean);
  const paragraph = (blocks[0] ?? '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (paragraph.length <= max) return paragraph;
  const cut = paragraph.slice(0, max + 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut.slice(0, max)).trimEnd()}…`;
}

/** `★★★★☆` for 4, `''` when there is no rating. */
export function ratingText(rating) {
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return '';
  return '★'.repeat(rating) + '☆'.repeat(5 - rating);
}
