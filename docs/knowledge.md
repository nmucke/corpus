# Knowledge module

The Knowledge module is the user's library of health and training sources:
YouTube videos, podcasts, articles, blog posts, papers, books and courses,
each with a short summary, fixed topics, free-form tags, private notes and a
rating. This document is the implementation contract: schema, service API,
HTTP routes, the link lookup, the browser views, and the assistant seam. It
follows the conventions of [supplements.md](supplements.md) and the local-data
rules of [architecture.md](architecture.md).

## Principles

- **Local, mode-scoped user data.** Sources are stored with the active data
  mode, exactly like programs and supplements. Demo and live records never
  mix, and demo mode is not seeded by the server; the browser offers a handful
  of example sources in demo mode's empty state.
- **Capture first, curate later.** Saving a link must take seconds: paste a
  link, let Corpus fill in what it can, pick topics, save. Summary, tags,
  notes and rating can come after the source has been read or watched.
- **Summaries carry provenance.** Every summary records who wrote it (`user`
  or `assistant`). A later assistant feature writes summaries and tags through
  the same service method the browser uses, and the interface labels an
  assistant summary as a draft until the user edits it.
- **Agents read the library through bounded tools.** Search and detail tools
  return compact, paged results; the full text of a source is stored apart
  from its row and is paged separately, so it never rides on `/api/state`.
- **One definition of search.** The pure helpers in
  `public/knowledge-filters.js` filter and sort sources for the browser, the
  service search and the assistant tool, so every surface agrees on what a
  query matches.

## Vocabulary (`public/knowledge-catalog.js`)

Shared by the server (validation) and the browser (labels), like
`supplements-catalog.js`.

| Export | Values |
| --- | --- |
| `SOURCE_KINDS` | `video` Video ▶ · `podcast` Podcast ♪ · `article` Article ¶ · `blog_post` Blog post ✎ · `paper` Paper § · `book` Book ▤ · `course` Course ◔ · `other` Other • (each `{ key, label, glyph }`) |
| `TOPICS` | `training` Training · `nutrition` Nutrition · `supplements` Supplements · `recovery` Recovery & sleep · `mobility` Mobility · `injury` Injury & rehab · `mindset` Mindset · `health` General health (each `{ key, label, hint }`) |
| `SOURCE_STATUSES` | `unread` Unread · `read` Read · `archived` Archived (each `{ key, label, hint }`) |
| `SUMMARY_AUTHORS` | `user`, `assistant` |
| `CONTENT_ORIGINS` | `user` (pasted), `fetch` (extracted by a fetcher), `assistant` |
| `LIMITS` | `title: 200, creator: 160, url: 2048, summary: 8000, notes: 8000, tag: 40, tags: 20, topics: 8, duration: 100000, content: 1_000_000` |
| `normalizeTag(value)` | lowercase, trimmed, runs of whitespace and underscores become one hyphen, other punctuation except `+ & . -` removed, cut to 40 chars; `''` when nothing is left |
| `normalizeTags(values)` | `normalizeTag` over an array, empties dropped, duplicates dropped, first 20 kept, order preserved |
| `normalizeUrl(value)` | `null` when the value is not an absolute `http:`/`https:` URL; otherwise a dedupe key: lowercase host without `www.`, `utm_*` / `fbclid` / `si` / `feature` query params dropped, fragment dropped, trailing slash dropped; a YouTube watch, share or shorts link becomes `youtube:<videoId>` |
| `displayHost(value)` | the host without `www.`, or `''` |
| `detectKind(url)` | `video` for youtube.com, youtu.be, vimeo.com; `podcast` for open.spotify.com/episode, podcasts.apple.com, overcast.fm, pocketcasts.com, castro.fm; `paper` for doi.org, pubmed.ncbi.nlm.nih.gov, arxiv.org, biorxiv.org, nature.com/articles, sciencedirect.com; `blog_post` for substack.com and medium.com; otherwise `article`; `null` when the URL does not parse |
| `SOURCE_KIND_KEYS`, `TOPIC_KEYS`, `SOURCE_STATUS_KEYS` | key arrays |

## Storage (schema version 9)

```sql
CREATE TABLE IF NOT EXISTS knowledge_sources (
  id TEXT PRIMARY KEY,                    -- randomUUID()
  mode TEXT NOT NULL,                     -- 'demo' | 'live'
  kind TEXT NOT NULL,                     -- SOURCE_KINDS key
  title TEXT NOT NULL,                    -- 1–200 chars
  url TEXT,                               -- absolute http(s) URL ≤ 2048 chars as entered (href), or null
  url_key TEXT,                           -- normalizeUrl(url), or null; unique per mode
  creator TEXT NOT NULL DEFAULT '',       -- 0–160 chars: author, channel, host or show
  published_on TEXT,                      -- YYYY-MM-DD or null
  duration_minutes INTEGER,               -- 1–100000 or null (watch, listen or reading time)
  topics_json TEXT NOT NULL,              -- JSON array of 0–8 unique TOPICS keys, catalog order
  summary TEXT NOT NULL DEFAULT '',       -- Markdown, ≤ 8000 chars
  summary_by TEXT,                        -- 'user' | 'assistant' while summary is non-empty, else null
  notes TEXT NOT NULL DEFAULT '',         -- Markdown, ≤ 8000 chars, the user's own takeaways
  rating INTEGER,                         -- 1–5 or null
  status TEXT NOT NULL DEFAULT 'unread',  -- SOURCE_STATUSES key
  read_at TEXT,                           -- ISO instant of the first move to `read`, cleared by `unread`
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS knowledge_sources_url ON knowledge_sources(mode, url_key) WHERE url_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS knowledge_sources_by_mode ON knowledge_sources(mode, created_at);
CREATE TABLE IF NOT EXISTS knowledge_source_tags (
  source_id TEXT NOT NULL REFERENCES knowledge_sources(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,                      -- normalizeTag output
  PRIMARY KEY (source_id, tag)
);
CREATE INDEX IF NOT EXISTS knowledge_tags_by_tag ON knowledge_source_tags(tag);
CREATE TABLE IF NOT EXISTS knowledge_content (
  source_id TEXT PRIMARY KEY REFERENCES knowledge_sources(id) ON DELETE CASCADE,
  text TEXT NOT NULL,                     -- full text or transcript, ≤ 1,000,000 chars
  origin TEXT NOT NULL,                   -- CONTENT_ORIGINS key
  char_count INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
```

Migration: bump `SCHEMA_VERSION` to 9 in `server/service.js`; the tables and
indexes are created with `IF NOT EXISTS` inside the existing `initialise`
block. No data migration is needed. Tags live in their own table so a tag
index and tag counts are one query; topics are a small fixed vocabulary and
stay on the row. Content is a separate table so a long transcript never rides
on the list payload.

## Public source shape

Every read returns rows in this shape (never `topics_json`, never `url_key`):

```js
{ id, kind, title, url, host, creator, published_on, duration_minutes,
  topics: ['training', ...], tags: ['creatine', ...], summary, summary_by, notes,
  rating, status, read_at, has_content, content_chars, created_at, updated_at }
```

`host` is `displayHost(url)`. `has_content` and `content_chars` come from a
left join on `knowledge_content`. `tags` are sorted alphabetically; `topics`
are in catalog order.

## Pure helpers (`server/knowledge.js`)

No SQLite, no clock other than the arguments. Exports at least:

```js
validateSource(body, { existing = null, today, fail })
  // → clean row fields for an insert (existing null) or a partial update
  //   (existing = the stored public shape). On an update only keys present in
  //   `body` (Object.hasOwn) are validated and replaced; the rest are taken
  //   from `existing`. Returns
  //   { kind, title, url, url_key, creator, published_on, duration_minutes, topics, tags,
  //     summary, notes, rating, status }.
summaryAuthor(nextSummary, previous, author)
  // → null when nextSummary is empty; `author` when the summary text changed
  //   (or is new); previous.summary_by when unchanged.
nextReadAt(nextStatus, previous, now)
  // → previous.read_at when status is unchanged; now when moving to `read`
  //   (keeping an earlier read_at if one exists); null when moving to `unread`;
  //   previous.read_at when moving to `archived`.
validateContent(body, { fail }) // → { text, origin }; text trimmed of trailing whitespace only, ≤ LIMITS.content; origin defaults to 'user'
knowledgeMarkdown({ mode, sources }) // the exports/knowledge.md text
```

Validation rules:

- `title` required after trim, ≤ 200. `creator` ≤ 160.
- `url`: `null` or `''` clears it. Otherwise must parse with `new URL` and use
  `http:` or `https:`; anything else is rejected, never silently dropped.
  Stored as `parsed.href`; `url_key = normalizeUrl(href)`.
- `kind`: catalog key. When creating without a `kind`, `detectKind(url)` or
  `'other'`.
- `published_on`: `null`/`''` or a real `YYYY-MM-DD` (the `isDateString` round
  trip from supplements.js). No future check.
- `duration_minutes`: `null`/`''` or an integer 1–100000.
- `topics`: array of catalog keys, duplicates dropped, returned in catalog
  order, at most 8. An unknown key is rejected.
- `tags`: array or comma-separated string; `normalizeTags`, which keeps the
  first 20 rather than rejecting a longer list.
- `summary`, `notes`: Markdown ≤ 8000 (empty allowed).
- `rating`: `null` or an integer 1–5.
- `status`: catalog key; a new source defaults to `unread`.

## Service API (`server/service.js`)

```js
getKnowledge()                                   // { mode, sources: [...], tags: [{ tag, count }] } — every source in the active mode, newest created first
getKnowledgeSource(id)                           // one public source or ServiceError('not_found', ..., 404)
searchKnowledge({ query, topic, tag, kind, status, limit = 10, offset = 0 })
                                                 // { items: [...], page: { offset, limit, total, nextOffset } } over filterSources + sortSources('added')
saveKnowledgeSource(body, { author = 'user' } = {})
                                                 // create when body.id is absent; partial update when it names a source in this mode
deleteKnowledgeSource(id)                        // { id, deleted: true }; tags and content cascade
getKnowledgeContent(id)                          // { source_id, text, origin, char_count, updated_at } — text '' and origin null when none
saveKnowledgeContent(id, body)                   // upsert; empty text deletes the row; returns getKnowledgeContent(id)
lookupKnowledgeUrl({ url })                      // metadata suggestions, see Lookup
```

Rules:

- `saveKnowledgeSource` runs `validateSource`, then checks the dedupe key:
  another source in the same mode with the same `url_key` is rejected with
  `ServiceError('duplicate_url', 'This link is already in your library as
  "<title>".', 409)` before anything is written. Insert or update the row,
  replace the tag rows, all in one `BEGIN IMMEDIATE` transaction, inside
  `serialiseWrite`. Returns the public source.
- `summary_by` is set with `summaryAuthor(clean.summary, existing, author)`.
  The browser never sends `summary_by`; the `author` option is the seam a
  future assistant annotation tool uses (`author: 'assistant'`).
- `read_at` is set with `nextReadAt`. The browser's "Mark as read" is
  `saveKnowledgeSource({ id, status: 'read' })`.
- `getKnowledge().tags` counts tags across every source in the mode, sorted by
  count descending then tag.
- `searchKnowledge` clamps `limit` to 1–50 and `offset` to ≥ 0. `status`
  follows the filter helper: `''` means unread + read, `'all'` means
  everything. The assistant tool passes through to it.
- `exportMarkdown` adds `knowledge.md` (`knowledgeMarkdown`): a demo banner
  like supplements, then one `##` section per source with kind, creator, link,
  published date, duration, topics, tags, rating, status, then the summary and
  notes under `###` headings (an assistant summary is headed
  `### Summary (assistant draft)`). Archived sources go last, after a
  `## Archived` divider, keeping their own `##` sections.
- `getState()` is unchanged: the library does not ride on `/api/state`.

## Lookup (`server/knowledge-lookup.js`)

"Fetch details" is a user-initiated read of the page the user pasted, made by
the local server so the browser never talks to the site itself. Pure functions
over an injected fetch, like `hevy.js`:

```js
isFetchableUrl(url)            // true only for http(s) with a host that is not localhost, *.local, *.internal, or a private/loopback literal IP
oembedEndpoint(url)            // 'https://www.youtube.com/oembed?...' for YouTube, 'https://vimeo.com/api/oembed.json?...' for Vimeo, 'https://open.spotify.com/oembed?...' for Spotify episodes; else null
parseIsoDuration('PT1H2M3S')   // minutes, rounded up, or null
parseHtmlMetadata(html, url)   // { title, creator, published_on, duration_minutes } from og:title / <title>, author / og:site_name / article:author, article:published_time / datePublished / itemprop="datePublished", itemprop="duration" / "lengthSeconds":"n" / og:video:duration; every field null when absent; HTML entities decoded in titles
lookupUrl(url, { fetchImpl = fetch, timeoutMs = 8000 } = {})
  // → { url: href, host, kind: detectKind(url), title, creator, published_on, duration_minutes, via: 'oembed' | 'page' | 'none' }
  //   Tries oEmbed first when there is an endpoint (title, author_name), then fetches the page for the rest
  //   (Accept text/html, a Corpus user agent, redirect 'follow', at most 1 MB read, AbortSignal.timeout).
  //   Any failure of one step leaves its fields null; only an invalid URL throws a
  //   LookupError (code 'validation', like HevyError; the service translates it into a
  //   ServiceError). A page that cannot be fetched at all returns via 'none'.
```

The service's `lookupKnowledgeUrl` validates the body and calls `lookupUrl`
with the real fetch. Demo mode may look up links: it is a read, and nothing is
stored.

## HTTP routes (`server/index.js`)

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| `GET` | `/api/knowledge` | — | `getKnowledge()` |
| `GET` | `/api/knowledge/:id` | — | one source |
| `GET` | `/api/knowledge/:id/content` | — | `getKnowledgeContent` |
| `POST` | `/api/knowledge` | source fields, optional `id` | saved source |
| `POST` | `/api/knowledge/lookup` | `{ url }` | lookup result |
| `PUT` | `/api/knowledge/:id/content` | `{ text, origin? }` (body limit 2 MB) | `getKnowledgeContent` |
| `DELETE` | `/api/knowledge/:id` | — | `{ id, deleted: true }` |

The literal `lookup` segment is matched before `/api/knowledge/:id`. The routes
sit with the other local writes (origin check only, no review session),
mirroring `/api/supplements`.

## Browser

### Navigation

A fourth sidebar group **Knowledge** (icon `◈`) between Supplements and
Settings, with two routes:

- `#knowledge` — nav label **Library**
- `#knowledge-queue` — nav label **Queue**

The "coming later" sidebar note becomes "Nutrition is coming later." The
router in `app.js` dispatches both routes to `public/knowledge.js`; `setMode`
calls `invalidateKnowledge()` like the other caches. Sync does not touch the
library.

### Files

- `public/knowledge-catalog.js` — vocabulary and URL/tag helpers (above).
- `public/knowledge-filters.js` — pure, tested helpers shared with the server:
  `filterSources(sources, { query, topic, kind, status, tag })`,
  `sortSources(sources, key)` (`added`, `published`, `title`, `rating`,
  `duration`), `tagCounts(sources)`, `topicCounts(sources)`,
  `queueStats(sources, today)` → `{ unread, minutes, unknownDurations, readThisMonth }`,
  `summaryPreview(source, max = 220)` (plain text from Markdown-ish source, first
  paragraph), `ratingText(rating)` (`★★★★☆`, `''` when null).
- `public/knowledge.js` — the two views, the source dialog (read), the editor
  dialog (form) and the cache (fetched once per mode from `/api/knowledge`,
  same cache/invalidate/generation pattern as `supplements.js`).
- `public/knowledge-samples.js` — six fictional example sources (example.com
  links, invented creators) that demo mode's empty state can add.
- `styles.css` gains one **Knowledge** section at the end; new tokens only if a
  shared one is missing.

### Library (`#knowledge`)

`heading('Knowledge', 'Library', 'Videos, podcasts and articles worth keeping, and what they taught you.', Add source)`.

1. **Toolbar panel** (no header): a search field (`type="search"`, placeholder
   "Search titles, creators, tags and summaries", filters as you type with a
   short debounce, `aria-label`), then a row of **topic chips** (`All` plus one
   toggle chip per topic with a count, `aria-pressed`), then selects for
   **Kind** (Any kind + catalog), **Status** (Unread & read · Unread · Read ·
   Archived · Everything) and **Sort** (Newest saved · Recently published ·
   Title · Rating · Shortest first). An active tag filter shows as a removable
   chip ("Tag: creatine ×"). Filter state lives in module variables, resets on
   mode change, and the panel subtitle reads `<n> of <m> sources`.
2. **Card grid** of the filtered, sorted sources, under
   `sectionHeading('Sources', '<n> of <m> sources')` rather than inside a
   second panel (a bordered card in a bordered panel costs a column). Card: kicker = kind glyph +
   kind label + ` · ` + creator when set; `h3.card-title` = title; `.card-meta`
   = host · published date · duration (each only when set); a two-to-three
   line summary excerpt (`summaryPreview`) or the quiet note "No summary yet";
   a pills row with the status pill (`Unread` info, `Read` positive,
   `Archived` neutral), one neutral pill per topic, a `Draft summary` accent
   pill when `summary_by === 'assistant'`, and the rating as `★★★★☆` with an
   `aria-label`; a tag row of small tag chips, each a button that sets the tag
   filter. `card-actions`: **Open** (an anchor styled `button secondary sm`,
   `target="_blank" rel="noopener noreferrer"`, only when `url` is set),
   **Details**, **Edit**.
3. Empty states: no sources at all → `emptyState({ title: 'Start your
   library', copy: 'Save the videos, podcasts and articles that shape how you
   train and eat. Summaries and tags make them easy to find later.', icon:
   '◈', action })` where the action is a secondary **Add source**, plus in
   demo mode a second secondary **Add example sources** that saves the samples
   one by one and toasts `Example sources added`. Filters that match nothing →
   a compact empty state "No sources match" with a **Clear filters** button.

### Source dialog (Details)

Eyebrow = kind label, h2 = title. `.dialog-stack` with: a meta line (creator ·
host · published · duration) and an **Open link** secondary button; the pills
row and tags as on the card; **Summary** rendered with `public/markdown.js`
(empty → "Not set" and the hint "Add a summary once you have read or watched
it, or let a draft be written for you later."); **Notes** rendered the same
way; **Full text** section: `<n> characters` or "Not added", with an
**Add text** / **Edit text** secondary button that swaps in a textarea, a
**Save text** secondary (the dialog's one primary is Edit) and **Cancel**,
saving through `PUT /api/knowledge/:id/content` (`origin: 'user'`); the row
then reads `<n> characters · Text saved` because the dialog stays open; a
`note` line "Added <date> · Updated <date>". Actions row: Close · **Delete**
(danger, two-click confirm "Really delete?" inside the same button, toast
`Source deleted`) · **Mark as read** / **Mark as unread** (secondary; toasts
`Source marked as read`, or `Source saved` + "It is back in your queue.") ·
**Edit** (primary). "Saved" and "read" dates use `dateLabel`, since
`created_at` and `read_at` are instants.

### Editor dialog (New / Edit)

Eyebrow `Source`, h2 `New source` or the title. Fields in order, all through
`field(label, options)`:

- **Link** (`type="url"`, placeholder `https://`) with a small secondary
  **Fetch details** button beside it in a `.field-row`, and the hint "Paste a
  YouTube, podcast or article link. Corpus fills in what it can." Typing a
  link sets Kind through `detectKind` when the user has not changed Kind by
  hand. Fetch details calls `POST /api/knowledge/lookup`, fills only fields
  that are still empty, and reports inline in a `.field-hint` ("Filled in
  title and creator from the page" or "Couldn't read that page; fill it in by
  hand", or "Nothing new to fill in; what it found is already set."). The
  form works without it.
- **Title** (required, maxLength 200)
- **Kind** (select) and **Creator** (placeholder "Author, channel or show")
  side by side in a `.field-row`
- **Topics**: `fieldset` + `legend.field-label` with one toggle button per
  topic (`aria-pressed`), like the weekday group in supplements.
- **Tags**: text input, hint "Comma separated, e.g. creatine, timing", with a
  `<datalist>` of the library's existing tags.
- **Published** (date) and **Duration (min)** (number, min 1, step 1) side by side
- **Status** (select) and **Rating** (select: Not rated · 1 ★ … 5 ★) side by side
- **Summary** (textarea, hint "What it says, in a few lines. Markdown works.")
- **Notes** (textarea, hint "Your own takeaways")

Inline `.form-error` on failure (the duplicate-link 409 message shows there);
success closes and toasts `Source added` / `Source saved`. The submit body
sends every field on create; on edit it may send every field too (the server
treats present keys as replacements), and never sends `summary_by`.

### Queue (`#knowledge-queue`)

`heading('Knowledge', 'Queue', 'What you saved but have not gotten to yet.', kind select, sort select)`.

1. **Stat cards**: **Unread** (count, suffix `<n> without a duration` when
   any), **Time to catch up** (`formatDuration` of the summed minutes, suffix
   "of unread sources with a duration"), **Read this month** (count of
   `read_at` in the current calendar month).
2. **Up next** panel: one `.today-row`-style row per unread source (kind
   filter applied), sorted by the sort select (Newest saved · Oldest saved ·
   Shortest first): kind glyph, title (strong), meta `creator · duration ·
   saved <formatDay>`, actions **Open** (when `url`) and **Mark as read**
   (secondary sm, toast `Source marked as read`). Empty → compact
   `emptyState` "Nothing queued" with copy "Everything you saved has been read.
   Add a source from the Library."
3. **Recently read** panel: the last ten by `read_at` descending, each with
   title, `read <formatDay>`, and either the note "Summary written" or a
   quiet **Add summary** button that opens the editor with the summary field
   focused. Empty → omitted.

## Assistant seam

Two read-only tools are registered in `server/assistant-tools.js` and titled
in `server/mcp.js`:

| Tool | Arguments | Result |
| --- | --- | --- |
| `corpus_search_knowledge` | `query?` (≤160), `topic?` (TOPICS key), `tag?` (≤40), `kind?` (SOURCE_KINDS key), `status?` (`''`, `unread`, `read`, `archived`, `all`), `limit?` 1–10, `offset?` | `page(...)` of `{ id, kind, title, creator, host, url, published_on, duration_minutes, topics, tags, rating, status, summary_by, summaryPreview (≤ 300 chars), hasContent }` via `service.searchKnowledge` |
| `corpus_get_knowledge_source` | `id`, `section?` (`summary` default · `notes` · `content`), `textOffset?`, `textLimit?` 1–2000 | the search row plus `{ section, text, page: { offset, limit, total, nextOffset } }`; `content` pages `service.getKnowledgeContent(id).text` |

`corpus_summary.counts` gains `knowledgeSources`.

Three write tools, used only when the user asks (the `corpus-annotate-knowledge`
skill):

| Tool | Arguments | Effect |
| --- | --- | --- |
| `corpus_add_knowledge_source` | `title` (required), `url?`, `kind?`, `creator?`, `published_on?`, `duration_minutes?`, `topics?`, `tags?`, `summary?` | `saveKnowledgeSource(body, { author: 'assistant' })`; returns the row plus `created: true`. A duplicate link is a 409 with the existing title. |
| `corpus_annotate_knowledge_source` | `id` (required), any of the fields above, `overwriteSummary?`, `replaceTags?` | Partial update through the same method with `author: 'assistant'`, so a written summary carries `summary_by: 'assistant'` and the Draft summary pill. Tags and topics are merged with the stored ones unless `replaceTags` is true; a summary the user wrote (`summary_by: 'user'`) is refused with a 409 unless `overwriteSummary` is true. Returns the row plus `written: [fields]`. |
| `corpus_save_knowledge_content` | `id`, `text` (1–120000 chars) | `saveKnowledgeContent(id, { text, origin: 'assistant' })`. Longer text is pasted in Corpus. |

`notes`, `rating`, `status` and `summary_by` are not accepted by any tool: the
server's argument allowlist refuses them, so the user's own reading, judgement
and reading history are never written by an assistant. A future transcript
fetcher lands in `saveKnowledgeContent(id, { text, origin: 'fetch' })`.

The assistant instructions (`assistant/AGENTS.md`, the `use-corpus` skill and
the analysis skill) tell the assistant to search the library only when the
user asks for it (what their saved sources say, or a named source), never on
its own initiative, to cite a source by title in its rationale, and never to
present a source's claims as medical advice. The `corpus-annotate-knowledge`
skill governs the writes: find the source, read what is stored, never invent
what it says, write only the requested fields, and report what was written.
