// Pure helpers for the Knowledge module: validation of a saved source, the
// provenance of its summary, when it counts as read, its full text, and the
// Markdown export. No SQLite and no clock other than the arguments, so the
// browser's create, the service's partial update and a future assistant
// annotation all go through the same rules.
import { SOURCE_KINDS, SOURCE_KIND_KEYS, SOURCE_STATUS_KEYS, SUMMARY_AUTHORS, CONTENT_ORIGINS, TOPICS, TOPIC_KEYS, LIMITS, normalizeTags, normalizeUrl, detectKind } from '../public/knowledge-catalog.js';
import { ratingText } from '../public/knowledge-filters.js';

// Standalone default so the module can be exercised without the service; the
// service injects its own `fail` so callers see a real ServiceError.
function throwValidation(code, message) { const error = new Error(message); error.code = code; throw error; }

const kindLabels = new Map(SOURCE_KINDS.map((kind) => [kind.key, kind.label]));
const topicLabels = new Map(TOPICS.map((topic) => [topic.key, topic.label]));
const TOPIC_ORDER = new Map(TOPIC_KEYS.map((key, index) => [key, index]));

function isObject(value) { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
// The same round trip supplements.js uses: `Date.parse` rolls an impossible
// day over, so only re-reading the ISO string proves the civil date is real.
function isDateString(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(value);
}
// A field the caller left out entirely, or cleared with null or an empty string.
function blank(value) { return value == null || value === ''; }

function text(value, max, name, fail, required = false) {
  if (value == null && !required) return '';
  if (typeof value !== 'string') fail('validation', `${name} must be text.`);
  const result = value.trim();
  if (required && !result) fail('validation', `${name} is required.`);
  if (result.length > max) fail('validation', `${name} is too long.`);
  return result;
}

// Rejected, never silently dropped: a javascript: or file: link in a saved
// record would otherwise reach the browser's Open button.
function sourceUrl(value, fail) {
  if (blank(value)) return null;
  if (typeof value !== 'string') fail('validation', 'Link must be text.');
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > LIMITS.url) fail('validation', 'Link is too long.');
  let parsed = null;
  try { parsed = new URL(trimmed); } catch { parsed = null; }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) fail('validation', 'Link must be an http or https address.');
  return parsed.href;
}

function topicList(value, fail) {
  if (blank(value)) return [];
  if (!Array.isArray(value)) fail('validation', 'Topics must be a list.');
  const seen = new Set();
  for (const topic of value) {
    if (!TOPIC_ORDER.has(topic)) fail('validation', 'Topic is not supported.');
    seen.add(topic);
  }
  if (seen.size > LIMITS.topics) fail('validation', `Pick at most ${LIMITS.topics} topics.`);
  return [...seen].sort((a, b) => TOPIC_ORDER.get(a) - TOPIC_ORDER.get(b));
}

function wholeNumber(value, { min, max, name, fail }) {
  if (blank(value)) return null;
  const number = typeof value === 'string' ? Number(value) : value;
  if (!Number.isInteger(number) || number < min || number > max) fail('validation', `${name} must be a whole number from ${min} to ${max}.`);
  return number;
}

/**
 * Clean row fields for an insert (`existing` null) or a partial update
 * (`existing` is the stored public source). On an update only the keys the
 * body actually carries are validated and replaced; everything else is taken
 * from the stored row, so a small patch cannot erase a field by omission.
 */
export function validateSource(body, { existing = null, today = null, fail = throwValidation } = {}) {
  if (!isObject(body)) fail('validation', 'Source must be an object.');
  const creating = !existing;
  // On a create every field is "present" and falls back to its own default.
  const sent = (key) => creating || Object.hasOwn(body, key);
  const stored = (key, fallback = null) => (creating ? fallback : existing[key] ?? fallback);

  const title = sent('title') ? text(body.title, LIMITS.title, 'Title', fail, true) : stored('title', '');
  const url = sent('url') ? sourceUrl(body.url, fail) : stored('url');
  const url_key = url ? normalizeUrl(url) : null;

  let kind;
  if (sent('kind') && !blank(body.kind)) {
    if (!SOURCE_KIND_KEYS.includes(body.kind)) fail('validation', 'Source kind is not supported.');
    kind = body.kind;
  } else kind = creating ? (detectKind(url) ?? 'other') : existing.kind;

  let status;
  if (sent('status') && !blank(body.status)) {
    if (!SOURCE_STATUS_KEYS.includes(body.status)) fail('validation', 'Status is not supported.');
    status = body.status;
  } else status = creating ? 'unread' : existing.status;

  let published_on = sent('published_on') ? (blank(body.published_on) ? null : body.published_on) : stored('published_on');
  if (published_on !== null && !isDateString(published_on)) fail('validation', 'Published date must be a YYYY-MM-DD date.');

  return {
    kind,
    title,
    url,
    url_key,
    creator: sent('creator') ? text(body.creator, LIMITS.creator, 'Creator', fail) : stored('creator', ''),
    published_on,
    duration_minutes: sent('duration_minutes')
      ? wholeNumber(body.duration_minutes, { min: 1, max: LIMITS.duration, name: 'Duration', fail })
      : stored('duration_minutes'),
    topics: sent('topics') ? topicList(body.topics, fail) : [...(existing.topics ?? [])],
    // A comma-separated string is what the editor's tag field sends; an empty
    // array is how the browser clears every tag.
    tags: sent('tags') ? normalizeTags(body.tags) : [...(existing.tags ?? [])],
    summary: sent('summary') ? text(body.summary, LIMITS.summary, 'Summary', fail) : stored('summary', ''),
    notes: sent('notes') ? text(body.notes, LIMITS.notes, 'Notes', fail) : stored('notes', ''),
    rating: sent('rating') ? wholeNumber(body.rating, { min: 1, max: 5, name: 'Rating', fail }) : stored('rating'),
    status,
  };
}

/**
 * Who wrote the summary that is about to be stored: nobody when it is empty,
 * `author` when the text is new or changed, and the recorded author when the
 * summary is untouched — so saving a rating never relabels an assistant draft
 * as the user's writing, and editing the text always does.
 */
export function summaryAuthor(nextSummary, previous = null, author = 'user') {
  const summary = typeof nextSummary === 'string' ? nextSummary : '';
  if (!summary) return null;
  const by = SUMMARY_AUTHORS.includes(author) ? author : 'user';
  if (previous && summary === (previous.summary ?? '')) return previous.summary_by ?? by;
  return by;
}

/**
 * `read_at` records the first time a source was read. Re-reading keeps the
 * original instant, archiving keeps it, and only moving back to `unread`
 * clears it.
 */
export function nextReadAt(nextStatus, previous = null, now = new Date().toISOString()) {
  const before = previous?.read_at ?? null;
  if (previous && nextStatus === previous.status) return before;
  if (nextStatus === 'read') return before ?? now;
  if (nextStatus === 'unread') return null;
  return before;
}

/** Clean full-text fields. Only trailing whitespace is trimmed: leading indentation can be part of a transcript. */
export function validateContent(body, { fail = throwValidation } = {}) {
  if (!isObject(body)) fail('validation', 'Content must be an object.');
  if (body.text != null && typeof body.text !== 'string') fail('validation', 'Text must be text.');
  const value = typeof body.text === 'string' ? body.text.replace(/\s+$/, '') : '';
  if (value.length > LIMITS.content) fail('validation', 'Text is too long.');
  const origin = blank(body.origin) ? 'user' : body.origin;
  if (!CONTENT_ORIGINS.includes(origin)) fail('validation', 'Content origin is not supported.');
  return { text: value, origin };
}

function sourceSection(source) {
  const lines = [`## ${source.title}`, ''];
  lines.push(
    `- Kind: ${kindLabels.get(source.kind) ?? source.kind}`,
    `- Creator: ${source.creator || 'Not set'}`,
    `- Link: ${source.url || 'Not set'}`,
    `- Published: ${source.published_on || 'Not set'}`,
    `- Duration: ${source.duration_minutes == null ? 'Not set' : `${source.duration_minutes} min`}`,
    `- Topics: ${(source.topics ?? []).map((topic) => topicLabels.get(topic) ?? topic).join(', ') || 'None'}`,
    `- Tags: ${(source.tags ?? []).join(', ') || 'None'}`,
    `- Rating: ${source.rating == null ? 'Not rated' : `${ratingText(source.rating)} (${source.rating}/5)`}`,
    `- Status: ${source.status}`,
    `- Full text: ${source.has_content ? `${source.content_chars} characters` : 'Not added'}`,
  );
  // The provenance the interface shows as a draft badge has to survive the
  // export: a reader must know which summary the user actually wrote.
  if (source.summary) lines.push('', `### Summary${source.summary_by === 'assistant' ? ' (assistant draft)' : ''}`, '', source.summary);
  if (source.notes) lines.push('', '### Notes', '', source.notes);
  lines.push('');
  return lines;
}

/** The `exports/knowledge.md` text: the live library first, archived sources last. */
export function knowledgeMarkdown({ mode, sources } = {}) {
  const list = Array.isArray(sources) ? sources : [];
  const lines = ['# Knowledge', ''];
  if (mode === 'demo') lines.push('> **Demo data** — these sources were saved against the demo mode.', '');
  const current = list.filter((source) => source.status !== 'archived');
  const archived = list.filter((source) => source.status === 'archived');
  if (!list.length) lines.push('- No sources yet', '');
  for (const source of current) lines.push(...sourceSection(source));
  if (archived.length) {
    lines.push('## Archived', '');
    for (const source of archived) lines.push(...sourceSection(source));
  }
  return lines.join('\n');
}
