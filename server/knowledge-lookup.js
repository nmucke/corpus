// "Fetch details" for a pasted link: the local server reads the page so the
// browser never talks to the site itself. Pure functions over an injected
// fetch, like hevy.js and google-health.js. Every step is best effort — a
// field the page does not carry stays null and a site that cannot be reached
// is reported as `via: 'none'` — so only an unusable URL throws.
import { detectKind, displayHost } from '../public/knowledge-catalog.js';

const USER_AGENT = 'Mozilla/5.0 (compatible; Corpus/0.1; local)';
// Enough for the <head> of any reasonable page; the rest is never parsed, so
// a site streaming megabytes of body cannot exhaust the local process.
const MAX_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 8000;

export class LookupError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'LookupError';
    this.code = code;
    this.status = status;
  }
}

function parseHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let parsed;
  try { parsed = new URL(value.trim()); } catch { return null; }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
}

// Literal addresses that never leave the laptop or its network. A name that
// resolves to one of these is not caught here: this is a guard against the
// obvious mistake, not a DNS-rebinding defence.
function privateIp(host) {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = v4.slice(1, 3).map(Number);
    if (v4.slice(1).some((part) => Number(part) > 255)) return true;
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  if (!host.startsWith('[') && !host.includes(':')) return false;
  const groups = expandV6(host.replace(/^\[|\]$/g, '').toLowerCase());
  if (!groups) return true; // an address that will not parse is not one to fetch
  if (groups.every((part) => part === 0)) return true; // ::
  if (groups.slice(0, 7).every((part) => part === 0) && groups[7] === 1) return true; // ::1
  if ((groups[0] & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((groups[0] & 0xffc0) === 0xfe80) return true; // link local fe80::/10
  // `new URL` rewrites an IPv4-mapped address into hex, so the private v4
  // ranges have to be checked after unpacking the last two groups.
  if (groups.slice(0, 5).every((part) => part === 0) && groups[5] === 0xffff) {
    return privateIp([groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.'));
  }
  return false;
}

// `::` expanded into its eight 16-bit groups, or null when it is not an address.
function expandV6(value) {
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : [];
  const parts = halves.length === 2 ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  if (parts.length !== 8) return null;
  const groups = parts.map((part) => (/^[0-9a-f]{1,4}$/.test(part) ? Number.parseInt(part, 16) : Number.NaN));
  return groups.some((part) => Number.isNaN(part)) ? null : groups;
}

/** True when Corpus may fetch this link: http(s), and not a host on this machine or network. */
export function isFetchableUrl(value) {
  const parsed = parseHttpUrl(value);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return false;
  return !privateIp(parsed.hostname.toLowerCase());
}

/** The oEmbed endpoint that describes this link without scraping it, or null. */
export function oembedEndpoint(value) {
  const parsed = parseHttpUrl(value);
  if (!parsed) return null;
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const href = parsed.href;
  if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtu.be') {
    return `https://www.youtube.com/oembed?url=${encodeURIComponent(href)}&format=json`;
  }
  if (host === 'vimeo.com' || host === 'player.vimeo.com') return `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(href)}`;
  if (host === 'open.spotify.com' && parsed.pathname.startsWith('/episode')) return `https://open.spotify.com/oembed?url=${encodeURIComponent(href)}`;
  return null;
}

/** `PT1H2M3S` → 63 minutes. Rounded up, because a part-minute is still a minute of listening. */
export function parseIsoDuration(value) {
  if (typeof value !== 'string') return null;
  const match = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value.trim());
  if (!match) return null;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => (part == null ? 0 : Number(part)));
  const total = days * 1440 + hours * 60 + minutes + seconds / 60;
  if (!Number.isFinite(total) || total <= 0) return null;
  return Math.ceil(total);
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", mdash: '—', ndash: '–', hellip: '…', rsquo: '\u2019', lsquo: '\u2018', ldquo: '\u201c', rdquo: '\u201d' };

/** Decode the entity references a page title actually carries; unknown names are left alone. */
function decodeEntities(value) {
  return String(value ?? '').replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]*);/gi, (whole, name) => {
    const key = name.toLowerCase();
    if (key.startsWith('#x')) { const code = Number.parseInt(key.slice(2), 16); return Number.isFinite(code) ? String.fromCodePoint(code) : whole; }
    if (key.startsWith('#')) { const code = Number.parseInt(key.slice(1), 10); return Number.isFinite(code) ? String.fromCodePoint(code) : whole; }
    return ENTITIES[key] ?? whole;
  });
}

function clean(value) {
  if (value == null) return null;
  const result = decodeEntities(String(value)).replace(/\s+/g, ' ').trim();
  return result || null;
}

// `<meta ...>` attributes come in either order and in either quote style, so
// the tag is located by its key first and its content read out of it.
function metaContent(html, attribute, key) {
  const pattern = new RegExp(`<meta[^>]*\\b${attribute}\\s*=\\s*["']${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'][^>]*>`, 'i');
  const tag = pattern.exec(html)?.[0];
  if (!tag) return null;
  return clean(/\bcontent\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1]);
}

function firstMeta(html, candidates) {
  for (const [attribute, key] of candidates) {
    const value = metaContent(html, attribute, key);
    if (value) return value;
  }
  return null;
}

// Only the fields the lookup needs, pulled out of any ld+json block that
// parses; a malformed block is skipped rather than failing the whole read.
function jsonLdFields(html) {
  const result = { creator: null, published: null, duration: null };
  const blocks = html.match(/<script[^>]+application\/ld\+json[^>]*>[\s\S]*?<\/script>/gi) ?? [];
  const visit = (node) => {
    if (Array.isArray(node)) { for (const item of node) visit(item); return; }
    if (!node || typeof node !== 'object') return;
    if (!result.published && typeof node.datePublished === 'string') result.published = node.datePublished;
    if (!result.published && typeof node.uploadDate === 'string') result.published = node.uploadDate;
    if (!result.duration && typeof node.duration === 'string') result.duration = node.duration;
    if (!result.creator) {
      const author = node.author ?? node.creator ?? node.publisher;
      const name = typeof author === 'string' ? author : Array.isArray(author) ? author[0]?.name : author?.name;
      if (typeof name === 'string' && name.trim()) result.creator = name;
    }
    for (const value of Object.values(node)) if (value && typeof value === 'object') visit(value);
  };
  for (const block of blocks) {
    const body = block.replace(/^<script[^>]*>/i, '').replace(/<\/script>$/i, '');
    try { visit(JSON.parse(body)); } catch { /* a broken block tells us nothing */ }
  }
  return result;
}

function isoDate(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return trimmed.slice(0, 10);
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
}

/** `{ title, creator, published_on, duration_minutes }` from a page's head; every absent field is null. */
export function parseHtmlMetadata(html, url = null) {
  const text = typeof html === 'string' ? html : '';
  const linked = jsonLdFields(text);
  const title = firstMeta(text, [['property', 'og:title'], ['name', 'og:title'], ['name', 'twitter:title'], ['itemprop', 'name']])
    ?? clean(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(text)?.[1]);
  const creator = firstMeta(text, [['name', 'author'], ['property', 'article:author'], ['name', 'article:author'], ['itemprop', 'author']])
    ?? clean(linked.creator)
    // A channel or publication name is a weaker answer than a byline, so it is last.
    ?? firstMeta(text, [['property', 'og:site_name'], ['name', 'og:site_name']]);
  const published = firstMeta(text, [['property', 'article:published_time'], ['name', 'article:published_time'], ['itemprop', 'datePublished'], ['name', 'datePublished'], ['property', 'og:video:release_date']])
    ?? linked.published;
  // YouTube states the length twice: as ISO 8601 in the itemprop and as whole
  // seconds in the player payload.
  const durationText = firstMeta(text, [['itemprop', 'duration']]) ?? linked.duration;
  let duration_minutes = parseIsoDuration(durationText);
  if (duration_minutes == null) {
    const seconds = Number(/"lengthSeconds"\s*:\s*"?(\d+)"?/.exec(text)?.[1] ?? metaContent(text, 'property', 'og:video:duration') ?? metaContent(text, 'name', 'og:video:duration'));
    if (Number.isFinite(seconds) && seconds > 0) duration_minutes = Math.ceil(seconds / 60);
  }
  return { title: title ?? null, creator: creator ?? null, published_on: isoDate(published), duration_minutes: duration_minutes ?? null, url: url ?? null };
}

// At most `MAX_BYTES` of body, read from the stream when there is one so an
// endless response is cut off rather than buffered whole.
async function readCapped(response, max = MAX_BYTES) {
  const reader = typeof response?.body?.getReader === 'function' ? response.body.getReader() : null;
  // A stub without a stream still reports its length, so the slice is the cap.
  if (!reader) return String(await response.text()).slice(0, max);
  const decoder = new TextDecoder('utf-8');
  let size = 0;
  let text = '';
  let finished = false;
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) { finished = true; break; }
      size += value.byteLength ?? value.length ?? 0;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    // Stopping at the cap leaves the response open; releasing it here is what
    // makes the limit a real limit rather than a parsing convention.
    if (!finished) { try { await reader.cancel(); } catch { /* already closed */ } }
  }
  return text.slice(0, max);
}

async function fetchText(fetchImpl, url, timeoutMs) {
  const response = await fetchImpl(url, {
    headers: { accept: 'text/html,application/json', 'user-agent': USER_AGENT },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response?.ok) return null;
  return readCapped(response);
}

/**
 * Metadata suggestions for a pasted link. oEmbed answers first where a site
 * offers it, then the page fills in what is left. A step that fails leaves its
 * own fields null; only a link Corpus must not fetch throws.
 */
export async function lookupUrl(url, { fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const parsed = parseHttpUrl(url);
  if (!parsed) throw new LookupError('validation', 'Link must be an http or https address.');
  if (!isFetchableUrl(parsed.href)) throw new LookupError('validation', 'Corpus only looks up links on the public web.');
  const result = { url: parsed.href, host: displayHost(parsed.href), kind: detectKind(parsed.href), title: null, creator: null, published_on: null, duration_minutes: null, via: 'none' };

  const endpoint = oembedEndpoint(parsed.href);
  let oembed = false;
  if (endpoint) {
    try {
      const body = await fetchText(fetchImpl, endpoint, timeoutMs);
      const data = body ? JSON.parse(body) : null;
      if (data && typeof data === 'object') {
        result.title = clean(data.title);
        result.creator = clean(data.author_name);
        if (Number.isFinite(data.duration) && data.duration > 0) result.duration_minutes = Math.ceil(data.duration / 60);
        oembed = Boolean(result.title || result.creator || result.duration_minutes);
      }
    } catch { /* best effort: the page read below still has a chance */ }
  }

  let page = false;
  try {
    const html = await fetchText(fetchImpl, parsed.href, timeoutMs);
    if (html) {
      const meta = parseHtmlMetadata(html, parsed.href);
      for (const key of ['title', 'creator', 'published_on', 'duration_minutes']) if (result[key] == null && meta[key] != null) result[key] = meta[key];
      page = Boolean(meta.title || meta.creator || meta.published_on || meta.duration_minutes);
    }
  } catch { /* a network error is an empty answer, never a failed request */ }

  result.via = oembed ? 'oembed' : page ? 'page' : 'none';
  return result;
}
