// Shared vocabulary for the Knowledge module. Imported by the server for
// validation and by the browser for labels, like supplements-catalog.js. The
// URL and tag helpers live here too because both sides must agree on what a
// duplicate link and a normalised tag look like.

export const SOURCE_KINDS = [
  { key: 'video', label: 'Video', glyph: '▶' },
  { key: 'podcast', label: 'Podcast', glyph: '♪' },
  { key: 'article', label: 'Article', glyph: '¶' },
  { key: 'blog_post', label: 'Blog post', glyph: '✎' },
  { key: 'paper', label: 'Paper', glyph: '§' },
  { key: 'book', label: 'Book', glyph: '▤' },
  { key: 'course', label: 'Course', glyph: '◔' },
  { key: 'other', label: 'Other', glyph: '•' },
];

export const TOPICS = [
  { key: 'training', label: 'Training', hint: 'Programming, technique, volume and intensity.' },
  { key: 'nutrition', label: 'Nutrition', hint: 'Diet, macros, meal timing and hydration.' },
  { key: 'supplements', label: 'Supplements', hint: 'What to take, how much and when.' },
  { key: 'recovery', label: 'Recovery & sleep', hint: 'Rest, sleep, stress and deloads.' },
  { key: 'mobility', label: 'Mobility', hint: 'Range of motion, stretching and warm-ups.' },
  { key: 'injury', label: 'Injury & rehab', hint: 'Pain, prevention and coming back.' },
  { key: 'mindset', label: 'Mindset', hint: 'Motivation, habits and consistency.' },
  { key: 'health', label: 'General health', hint: 'Everything else that keeps you well.' },
];

export const SOURCE_STATUSES = [
  { key: 'unread', label: 'Unread', hint: 'Saved, not yet read or watched.' },
  { key: 'read', label: 'Read', hint: 'Read or watched.' },
  { key: 'archived', label: 'Archived', hint: 'Kept for reference, hidden by default.' },
];

export const SUMMARY_AUTHORS = ['user', 'assistant'];
export const CONTENT_ORIGINS = ['user', 'fetch', 'assistant'];

export const LIMITS = Object.freeze({
  title: 200,
  creator: 160,
  url: 2048,
  summary: 8000,
  notes: 8000,
  tag: 40,
  tags: 20,
  topics: 8,
  duration: 100_000,
  content: 1_000_000,
});

export const SOURCE_KIND_KEYS = SOURCE_KINDS.map((kind) => kind.key);
export const TOPIC_KEYS = TOPICS.map((topic) => topic.key);
export const SOURCE_STATUS_KEYS = SOURCE_STATUSES.map((status) => status.key);

/** `Creatine Timing` → `creatine-timing`; `''` when nothing usable is left. */
export function normalizeTag(value) {
  if (typeof value !== 'string') return '';
  return value
    .toLowerCase()
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/[^\p{L}\p{N}+&.\-]/gu, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, LIMITS.tag);
}

/** Normalised, de-duplicated tags in their original order, at most `LIMITS.tags`. */
export function normalizeTags(values) {
  const list = Array.isArray(values) ? values : typeof values === 'string' ? values.split(',') : [];
  const seen = new Set();
  const result = [];
  for (const value of list) {
    const tag = normalizeTag(value);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    result.push(tag);
    if (result.length >= LIMITS.tags) break;
  }
  return result;
}

function parseHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let parsed;
  try { parsed = new URL(value.trim()); } catch { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return parsed;
}

function bareHost(hostname) { return String(hostname || '').toLowerCase().replace(/^www\./, ''); }

const TRACKING_PARAMS = new Set(['fbclid', 'gclid', 'si', 'feature', 'ref', 'ref_src']);

/** The 11-character id of a YouTube watch, share, embed or shorts link, or null. */
function youtubeId(parsed) {
  const host = bareHost(parsed.hostname);
  if (host === 'youtu.be') return parsed.pathname.split('/').filter(Boolean)[0] || null;
  if (host !== 'youtube.com' && host !== 'm.youtube.com' && host !== 'music.youtube.com') return null;
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments[0] === 'watch') return parsed.searchParams.get('v') || null;
  if (['shorts', 'embed', 'live', 'v'].includes(segments[0])) return segments[1] || null;
  return null;
}

/**
 * The key two links share when they point at the same thing: lowercase host
 * without `www.`, tracking params and fragment dropped, trailing slash dropped.
 * A YouTube link collapses to `youtube:<id>`. Null when not an http(s) URL.
 */
export function normalizeUrl(value) {
  const parsed = parseHttpUrl(value);
  if (!parsed) return null;
  const video = youtubeId(parsed);
  if (video) return `youtube:${video}`;
  const params = [...parsed.searchParams.entries()]
    .filter(([key]) => !key.toLowerCase().startsWith('utm_') && !TRACKING_PARAMS.has(key.toLowerCase()))
    .sort(([a], [b]) => a.localeCompare(b));
  const query = params.length ? `?${new URLSearchParams(params).toString()}` : '';
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${bareHost(parsed.hostname)}${path}${query}`;
}

/** `https://www.youtube.com/watch?v=x` → `youtube.com`; `''` when not a URL. */
export function displayHost(value) {
  const parsed = parseHttpUrl(value);
  return parsed ? bareHost(parsed.hostname) : '';
}

const VIDEO_HOSTS = ['youtube.com', 'm.youtube.com', 'youtu.be', 'vimeo.com'];
const PODCAST_HOSTS = ['podcasts.apple.com', 'overcast.fm', 'pocketcasts.com', 'pca.st', 'castro.fm'];
const PAPER_HOSTS = ['doi.org', 'pubmed.ncbi.nlm.nih.gov', 'arxiv.org', 'biorxiv.org', 'medrxiv.org', 'sciencedirect.com', 'link.springer.com'];
const BLOG_HOSTS = ['substack.com', 'medium.com'];

function hostMatches(host, list) { return list.some((item) => host === item || host.endsWith(`.${item}`)); }

/** The kind a link most likely is, or null when the value is not a URL. */
export function detectKind(value) {
  const parsed = parseHttpUrl(value);
  if (!parsed) return null;
  const host = bareHost(parsed.hostname);
  if (hostMatches(host, VIDEO_HOSTS)) return 'video';
  if (host === 'open.spotify.com' && parsed.pathname.startsWith('/episode')) return 'podcast';
  if (hostMatches(host, PODCAST_HOSTS)) return 'podcast';
  if (hostMatches(host, PAPER_HOSTS) || (host === 'nature.com' && parsed.pathname.startsWith('/articles'))) return 'paper';
  if (hostMatches(host, BLOG_HOSTS)) return 'blog_post';
  return 'article';
}
