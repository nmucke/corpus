// Knowledge: the Library (#knowledge) and the Queue (#knowledge-queue), plus
// the source dialog, the editor form and the cache.
//
// The library does not ride on `/api/state`, so `/api/knowledge` is fetched
// once per data mode and cached with the same generation guard as
// supplements.js. Every write invalidates that cache and calls `refresh()`.
//
// Filtering is a local operation: the whole library is already in memory, so
// the toolbar filters and sorts in place and only the results container is
// rebuilt. That keeps the caret in the search box while the grid updates.

import { LIMITS, SOURCE_KINDS, SOURCE_STATUSES, TOPICS, detectKind } from './knowledge-catalog.js';
import { filterSources, orderTopics, queueStats, ratingText, sortSources, summaryPreview, tagCounts } from './knowledge-filters.js';
import { SAMPLE_SOURCES } from './knowledge-samples.js';
import { loadBody, panel } from './metrics.js';
import { localDateKey } from './program-timeline.js';
import { markdownBlock } from './markdown.js';

/** Long enough to swallow a burst of typing, short enough to feel live. */
const SEARCH_DEBOUNCE = 150;
/** Rows in the Queue's "Recently read" panel. */
const RECENT_READS = 10;
/** Tag suggestions offered in the editor's datalist. */
const TAG_SUGGESTIONS = 40;

let cache = { key: null, data: null };
let inflight = null;
/** Bumped by every invalidation, so a reply already in flight cannot re-fill a
 *  cache that a write has just made stale. */
let generation = 0;

const DEFAULT_FILTERS = { query: '', topic: '', kind: '', status: '', tag: '', sort: 'added' };
const DEFAULT_QUEUE = { kind: '', sort: 'added' };
let filters = { ...DEFAULT_FILTERS };
let queue = { ...DEFAULT_QUEUE };
/** The mode the filters were chosen in; a different one resets them. */
let filterMode = null;

function cacheKey(ctx) { return ctx.state?.mode || 'demo'; }

function cachedKnowledge(ctx) { return cache.key === cacheKey(ctx) ? cache.data : null; }

export function invalidateKnowledge() {
  generation += 1;
  cache = { key: null, data: null };
  inflight = null;
}

function normalize(data) {
  return {
    mode: data?.mode || 'demo',
    sources: Array.isArray(data?.sources) ? data.sources : [],
    tags: Array.isArray(data?.tags) ? data.tags : [],
  };
}

/** Fetches the whole library once per data mode, de-duplicating concurrent calls. */
function loadKnowledge(ctx) {
  const key = cacheKey(ctx);
  const ready = cachedKnowledge(ctx);
  if (ready) return Promise.resolve(ready);
  if (!inflight || inflight.key !== key) {
    const era = generation;
    const promise = ctx.api('/api/knowledge')
      .then((data) => {
        const fresh = normalize(data);
        if (era === generation) cache = { key, data: fresh };
        return fresh;
      })
      .finally(() => { if (inflight?.promise === promise) inflight = null; });
    inflight = { key, promise };
  }
  return inflight.promise;
}

/** A filter chosen against demo data means nothing against live data. */
function syncMode(ctx) {
  const mode = cacheKey(ctx);
  if (filterMode === mode) return;
  filterMode = mode;
  filters = { ...DEFAULT_FILTERS };
  queue = { ...DEFAULT_QUEUE };
}

/* --------------------------------------------------------------- vocabulary */

function kindEntry(key) { return SOURCE_KINDS.find((item) => item.key === key) || SOURCE_KINDS[SOURCE_KINDS.length - 1]; }
function topicLabel(key) { return TOPICS.find((item) => item.key === key)?.label || key; }
function statusEntry(key) { return SOURCE_STATUSES.find((item) => item.key === key) || SOURCE_STATUSES[0]; }

const STATUS_TONE = { unread: 'pill--info', read: 'pill--positive', archived: 'pill--neutral' };

const STATUS_OPTIONS = [
  { value: '', label: 'Unread & read' },
  { value: 'unread', label: 'Unread' },
  { value: 'read', label: 'Read' },
  { value: 'archived', label: 'Archived' },
  { value: 'all', label: 'Everything' },
];

const SORT_OPTIONS = [
  { value: 'added', label: 'Newest saved' },
  { value: 'published', label: 'Recently published' },
  { value: 'title', label: 'Title' },
  { value: 'rating', label: 'Rating' },
  { value: 'duration', label: 'Shortest first' },
];

const QUEUE_SORT_OPTIONS = [
  { value: 'added', label: 'Newest saved' },
  { value: 'oldest', label: 'Oldest saved' },
  { value: 'duration', label: 'Shortest first' },
];

function kindOptions(anyLabel = 'Any kind') {
  return [{ value: '', label: anyLabel }, ...SOURCE_KINDS.map((kind) => ({ value: kind.key, label: kind.label }))];
}

/* ------------------------------------------------------------------ writing */

function saveSource(ctx, body) {
  return ctx.api('/api/knowledge', { method: 'POST', body: JSON.stringify(body) });
}

/**
 * One write path for the controls on a page: busy on the pressed control,
 * invalidate, refresh (which re-renders), then one outcome toast.
 */
async function write(ctx, control, { run, title, message = '', errorTitle = 'Couldn’t save source' }) {
  ctx.setBusy(control, true);
  try {
    await run();
    invalidateKnowledge();
    await ctx.refresh();
    ctx.toast(title, message);
  } catch (error) {
    ctx.toast(errorTitle, error.message || 'Please try again.', 'error');
    if (control?.isConnected) ctx.setBusy(control, false);
  }
}

/**
 * A dialog cannot be re-opened while it is open, and the shell clears the body
 * on the `close` event, which fires as its own task — so the next dialog is
 * built after that task has run.
 */
function reopen(ctx, run) {
  ctx.closeDialog();
  window.setTimeout(run, 0);
}

/* ------------------------------------------------------------------- pieces */

/** A safe external link: only explicit web destinations ever become an href. */
function openLink(ctx, url, text = 'Open', size = 'sm') {
  if (!/^https?:\/\//i.test(String(url || ''))) return null;
  const link = ctx.node('a', `button secondary${size ? ` ${size}` : ''}`, text);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

/** Kind glyph + kind label, and the creator when there is one. */
function kicker(ctx, source) {
  const entry = kindEntry(source.kind);
  const glyph = ctx.node('span', 'knowledge-glyph', entry.glyph);
  glyph.setAttribute('aria-hidden', 'true');
  const text = [entry.label, source.creator].filter(Boolean).join(' · ');
  return ctx.add(ctx.node('p', 'label-caps knowledge-kicker'), glyph, ctx.node('span', '', text));
}

/** Host · published · duration, each only when it is set. */
function metaText(ctx, source) {
  const { formatDay, formatDuration } = ctx.format;
  return [
    source.host,
    source.published_on ? formatDay(source.published_on, { year: 'numeric', month: 'short', day: 'numeric' }) : '',
    source.duration_minutes ? formatDuration(source.duration_minutes) : '',
  ].filter(Boolean).join(' · ');
}

function statusPill(ctx, status) {
  const entry = statusEntry(status);
  const pill = ctx.node('span', `pill ${STATUS_TONE[entry.key] || 'pill--neutral'}`, entry.label);
  pill.title = entry.hint;
  return pill;
}

/** `★★★★☆` with the reading spelled out, because stars are not text to a reader. */
function ratingBadge(ctx, rating) {
  const stars = ratingText(rating);
  if (!stars) return null;
  const badge = ctx.node('span', 'knowledge-rating', stars);
  badge.setAttribute('role', 'img');
  badge.setAttribute('aria-label', `Rated ${rating} of 5`);
  return badge;
}

/** Status, topics, the draft marker and the rating, in that order. */
function pillRow(ctx, source) {
  const { node, add } = ctx;
  return add(node('div', 'knowledge-pills'),
    statusPill(ctx, source.status),
    orderTopics(source.topics).map((topic) => node('span', 'pill pill--neutral', topicLabel(topic))),
    // "Draft" is the word for AI output everywhere in Corpus (docs/ui.md).
    source.summary_by === 'assistant' ? node('span', 'pill pill--accent', 'Draft summary') : null,
    ratingBadge(ctx, source.rating));
}

/** Tag chips. `onPick` makes them filter buttons; without it they are labels. */
function tagRow(ctx, source, onPick = null) {
  const { node, add } = ctx;
  const tags = Array.isArray(source.tags) ? source.tags : [];
  if (!tags.length) return null;
  const row = node('div', 'knowledge-tags');
  for (const tag of tags) {
    if (!onPick) { row.append(node('span', 'tag-chip', tag)); continue; }
    const chip = node('button', 'tag-chip', tag);
    chip.type = 'button';
    const active = filters.tag === tag;
    chip.setAttribute('aria-pressed', String(active));
    chip.title = active ? `Stop filtering by ${tag}` : `Show only sources tagged ${tag}`;
    chip.addEventListener('click', () => onPick(active ? '' : tag));
    row.append(chip);
  }
  return row;
}

/* ---------------------------------------------------------------- the cards */

function sourceCard(ctx, source, data, view) {
  const { node, add } = ctx;
  const card = node('article', 'card knowledge-card');
  const meta = metaText(ctx, source);
  const excerpt = summaryPreview(source);
  add(card,
    kicker(ctx, source),
    node('h3', 'card-title', source.title || 'Untitled source'),
    meta ? node('p', 'card-meta', meta) : null,
    excerpt ? node('p', 'knowledge-excerpt', excerpt) : node('p', 'note', 'No summary yet'),
    pillRow(ctx, source),
    tagRow(ctx, source, (tag) => { filters.tag = tag; view.sync(); view.refresh(); }),
    add(node('div', 'card-actions'),
      openLink(ctx, source.url),
      ctx.button('Details', { size: 'sm', onClick: () => showSource(ctx, source, data) }),
      ctx.button('Edit', { size: 'sm', onClick: () => editSource(ctx, source, data) })));
  return card;
}

/* -------------------------------------------------------------- the toolbar */

/**
 * The filter bar. It owns the controls and writes straight into the module's
 * filter state; `view.refresh()` redraws the results, `view.sync()` pushes the
 * state back into the controls after something else changed it.
 */
function libraryToolbar(ctx, data, view) {
  const { node, add } = ctx;
  const bar = node('div', 'knowledge-toolbar');

  const search = node('input', 'input');
  search.type = 'search';
  search.placeholder = 'Search titles, creators, tags and summaries';
  search.setAttribute('aria-label', 'Search your library');
  search.value = filters.query;
  let timer = 0;
  search.addEventListener('input', () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => { filters.query = search.value; view.refresh(); }, SEARCH_DEBOUNCE);
  });

  // The one filter that is set from somewhere else (a chip on a card), so it
  // needs a visible, removable home in the toolbar.
  const tagChip = node('button', 'knowledge-tag-filter');
  tagChip.type = 'button';
  tagChip.addEventListener('click', () => { filters.tag = ''; view.sync(); view.refresh(); });
  const tagLabel = node('span', '');
  const tagCross = node('span', '', '×');
  tagCross.setAttribute('aria-hidden', 'true');
  add(tagChip, tagLabel, tagCross);
  const searchRow = add(node('div', 'knowledge-search-row'), add(node('div', 'search-field'), search), tagChip);

  const chipRow = node('div', 'knowledge-chips');
  chipRow.setAttribute('role', 'group');
  chipRow.setAttribute('aria-label', 'Filter by topic');
  const chips = [];
  const addChip = (topic, label, title) => {
    const control = node('button', 'topic-chip');
    control.type = 'button';
    control.title = title;
    const text = node('span', '', label);
    const count = node('span', 'topic-chip-count', '');
    add(control, text, count);
    control.addEventListener('click', () => { filters.topic = topic; view.sync(); view.refresh(); });
    chipRow.append(control);
    chips.push({ topic, control, count });
  };
  addChip('', 'All', 'Every topic');
  for (const topic of TOPICS) addChip(topic.key, topic.label, topic.hint);

  const kind = ctx.field('Kind', { options: kindOptions(), value: filters.kind });
  const status = ctx.field('Status', { options: STATUS_OPTIONS, value: filters.status });
  const sort = ctx.field('Sort', { options: SORT_OPTIONS, value: filters.sort });
  for (const [key, control] of [['kind', kind], ['status', status], ['sort', sort]]) {
    control.control.addEventListener('change', () => { filters[key] = control.control.value; view.refresh(); });
  }
  const selects = add(node('div', 'knowledge-selects'), kind, status, sort);

  add(bar, searchRow, chipRow, selects);

  const sync = () => {
    search.value = filters.query;
    kind.control.value = filters.kind;
    status.control.value = filters.status;
    sort.control.value = filters.sort;
    tagChip.hidden = !filters.tag;
    tagLabel.textContent = `Tag: ${filters.tag}`;
    tagChip.setAttribute('aria-label', `Remove the ${filters.tag} tag filter`);
    for (const chip of chips) chip.control.setAttribute('aria-pressed', String(chip.topic === filters.topic));
  };

  // Counts follow the status and kind selection, so the number on a chip is
  // the number of sources that chip would leave on screen.
  const countTopics = () => {
    const scope = filterSources(data.sources, { kind: filters.kind, status: filters.status });
    const perTopic = new Map();
    for (const source of scope) for (const topic of source.topics ?? []) perTopic.set(topic, (perTopic.get(topic) ?? 0) + 1);
    for (const chip of chips) {
      const value = chip.topic ? perTopic.get(chip.topic) ?? 0 : scope.length;
      chip.count.textContent = ctx.format.formatNumber(value);
      chip.control.classList.toggle('is-empty', value === 0 && Boolean(chip.topic));
    }
  };

  return { element: bar, sync, countTopics };
}

/* ------------------------------------------------------------ library view */

function addSourceButton(ctx, data, variant = 'primary') {
  return ctx.button('Add source', { variant, icon: '+', onClick: () => editSource(ctx, null, data) });
}

/** Demo mode only: saves the six examples one by one, then reports once. */
function addSamplesButton(ctx) {
  const control = ctx.button('Add example sources', {
    onClick: () => write(ctx, control, {
      run: async () => { for (const sample of SAMPLE_SOURCES) await saveSource(ctx, sample); },
      title: 'Example sources added',
      message: 'They are demo data, and never touch your live library.',
      errorTitle: 'Couldn’t save source',
    }),
  });
  return control;
}

function emptyLibrary(ctx, data) {
  const { node, add } = ctx;
  const actions = add(node('div', 'knowledge-empty-actions'), addSourceButton(ctx, data, 'secondary'));
  if (ctx.state?.mode === 'demo') actions.append(addSamplesButton(ctx));
  return ctx.emptyState({
    title: 'Start your library',
    copy: 'Save the videos, podcasts and articles that shape how you train and eat. Summaries and tags make them easy to find later.',
    icon: '◈',
    action: actions,
  });
}

function libraryBody(ctx, data) {
  const { node } = ctx;
  if (!data.sources.length) return [panel(ctx, emptyLibrary(ctx, data))];

  const results = node('div', 'knowledge-results');
  // The deck sits outside a panel, like the Supplements stack: a bordered card
  // inside a bordered panel is one frame too many, and the panel's padding
  // costs a whole column at 1400px. So the count goes in a section heading.
  const header = ctx.sectionHeading('Sources', 'Loading…');
  const subtitle = header.querySelector('p');
  const view = { refresh: () => {}, sync: () => {} };
  const toolbar = libraryToolbar(ctx, data, view);
  view.sync = toolbar.sync;

  view.refresh = () => {
    toolbar.countTopics();
    const rows = sortSources(filterSources(data.sources, filters), filters.sort);
    subtitle.textContent = `${ctx.format.formatNumber(rows.length)} of ${ctx.format.plural(data.sources.length, 'source')}`;
    if (!rows.length) {
      results.replaceChildren(ctx.emptyState({
        title: 'No sources match',
        copy: 'Nothing in your library matches these filters.',
        compact: true,
        action: ctx.button('Clear filters', {
          onClick: () => { filters = { ...DEFAULT_FILTERS }; view.sync(); view.refresh(); },
        }),
      }));
      return;
    }
    const grid = node('div', 'card-grid');
    for (const source of rows) grid.append(sourceCard(ctx, source, data, view));
    results.replaceChildren(grid);
  };

  view.sync();
  view.refresh();
  return [panel(ctx, toolbar.element), header, results];
}

export function renderKnowledge(ctx) {
  const { node, add } = ctx;
  syncMode(ctx);
  const view = node('section', 'view section-page knowledge-view');
  const body = node('div', 'panel-stack');
  const options = {
    view,
    body,
    fill: (data) => body.replaceChildren(...libraryBody(ctx, data)),
    cached: () => cachedKnowledge(ctx),
    load: () => loadKnowledge(ctx),
    loadingCopy: 'Opening your library…',
    failTitle: 'Couldn’t load your library',
  };
  add(view, ctx.heading(
    'Knowledge',
    'Library',
    'Videos, podcasts and articles worth keeping, and what they taught you.',
    addSourceButton(ctx, cachedKnowledge(ctx)),
  ), body);
  loadBody(ctx, options);
  return view;
}

/* -------------------------------------------------------------- read dialog */

function proseSection(ctx, title, text, hint = '') {
  const { node, add } = ctx;
  const section = node('section', 'knowledge-prose');
  const filled = Boolean(String(text || '').trim());
  return add(section,
    node('h3', '', title),
    filled ? markdownBlock(text) : node('p', 'note', ctx.format.NOT_SET),
    !filled && hint ? node('p', 'field-hint', hint) : null);
}

/**
 * The full text lives in its own table so it never rides on the list payload:
 * the row only carries its size, and the text itself is fetched when the user
 * asks to edit it.
 */
function contentSection(ctx, source, error) {
  const { node, add } = ctx;
  const { plural } = ctx.format;
  const body = node('div', 'knowledge-content');
  const section = add(node('section', 'knowledge-prose'), node('h3', '', 'Full text'), body);

  // The dialog stays open after a save, so the outcome is reported on the row
  // itself rather than with a toast (docs/ui.md: toasts follow a closed dialog).
  const showSize = (outcome = '') => {
    const open = ctx.button(source.has_content ? 'Edit text' : 'Add text', { size: 'sm', onClick: () => startEdit(open) });
    const reading = source.has_content ? plural(source.content_chars || 0, 'character') : 'Not added';
    body.replaceChildren(add(node('div', 'knowledge-content-row'),
      node('p', 'note', outcome ? `${reading} · ${outcome}` : reading),
      open));
  };

  const startEdit = async (control) => {
    error.textContent = '';
    ctx.setBusy(control, true);
    let text = '';
    try {
      if (source.has_content) text = (await ctx.api(`/api/knowledge/${encodeURIComponent(source.id)}/content`)).text || '';
    } catch (failure) {
      error.textContent = failure.message;
      ctx.setBusy(control, false);
      return;
    }
    const area = ctx.field('Text', {
      tag: 'textarea',
      value: text,
      rows: 8,
      maxLength: LIMITS.content,
      hint: 'A transcript or the article itself. It is stored apart from the list, so length costs the Library nothing.',
    });
    // Secondary: the dialog's one primary is Edit in its actions row.
    const save = ctx.button('Save text', { size: 'sm', onClick: () => commit(save, area.control.value) });
    body.replaceChildren(area, add(node('div', 'form-row'),
      ctx.button('Cancel', { size: 'sm', onClick: showSize }),
      save));
    area.control.focus();
  };

  const commit = async (control, text) => {
    error.textContent = '';
    ctx.setBusy(control, true);
    try {
      const saved = await ctx.api(`/api/knowledge/${encodeURIComponent(source.id)}/content`, {
        method: 'PUT',
        body: JSON.stringify({ text, origin: 'user' }),
      });
      source.content_chars = Number(saved?.char_count) || 0;
      source.has_content = source.content_chars > 0;
      invalidateKnowledge();
      await ctx.refresh();
      showSize(source.has_content ? 'Text saved' : 'Text removed');
    } catch (failure) {
      error.textContent = failure.message;
      ctx.setBusy(control, false);
    }
  };

  showSize();
  return section;
}

/** Close · Delete (two-step, in the button) · Mark as read/unread · Edit. */
function sourceDialogActions(ctx, source, data, error) {
  const { node, add } = ctx;

  const remove = ctx.button('Delete', { variant: 'danger' });
  const label = remove.querySelector('span');
  let armed = false;
  remove.addEventListener('click', async () => {
    if (!armed) { armed = true; label.textContent = 'Really delete?'; return; }
    error.textContent = '';
    ctx.setBusy(remove, true);
    try {
      await ctx.api(`/api/knowledge/${encodeURIComponent(source.id)}`, { method: 'DELETE' });
      ctx.closeDialog();
      invalidateKnowledge();
      await ctx.refresh();
      ctx.toast('Source deleted', 'Its notes, tags and stored text went with it.');
    } catch (failure) {
      error.textContent = failure.message;
      ctx.setBusy(remove, false);
    }
  });

  const isRead = source.status === 'read';
  const mark = ctx.button(isRead ? 'Mark as unread' : 'Mark as read', {
    onClick: async () => {
      error.textContent = '';
      ctx.setBusy(mark, true);
      try {
        await saveSource(ctx, { id: source.id, status: isRead ? 'unread' : 'read' });
        ctx.closeDialog();
        invalidateKnowledge();
        await ctx.refresh();
        if (isRead) ctx.toast('Source saved', 'It is back in your queue.');
        else ctx.toast('Source marked as read', source.title);
      } catch (failure) {
        error.textContent = failure.message;
        ctx.setBusy(mark, false);
      }
    },
  });

  return add(node('div', 'dialog-actions'),
    ctx.button('Close', { onClick: ctx.closeDialog }),
    remove,
    mark,
    ctx.button('Edit', { variant: 'primary', onClick: () => reopen(ctx, () => editSource(ctx, source, data)) }));
}

function showSource(ctx, source, data) {
  const { node, add } = ctx;
  const { dateLabel, NOT_SET } = ctx.format;
  const content = node('div', 'dialog-stack');
  const error = node('p', 'form-error');
  error.setAttribute('role', 'alert');

  const meta = [source.creator, metaText(ctx, source)].filter(Boolean).join(' · ');
  const head = add(node('div', 'knowledge-dialog-head'),
    node('p', 'note', meta || NOT_SET),
    openLink(ctx, source.url, 'Open link', ''));

  const when = (value) => dateLabel(value, { dateStyle: 'medium' });
  add(content,
    head,
    pillRow(ctx, source),
    tagRow(ctx, source),
    proseSection(ctx, 'Summary', source.summary, 'Add a summary once you have read or watched it, or let a draft be written for you later.'),
    proseSection(ctx, 'Notes', source.notes),
    contentSection(ctx, source, error),
    node('p', 'note', `Added ${when(source.created_at)} · Updated ${when(source.updated_at)}`),
    error,
    sourceDialogActions(ctx, source, data, error));
  ctx.openDialog(kindEntry(source.kind).label, source.title || 'Untitled source', content);
}

/* ------------------------------------------------------------ editor dialog */

/** Topics are the fixed shelves, so they are toggles rather than a multi-select. */
function topicGroup(ctx, selected) {
  const { node, add } = ctx;
  const group = node('fieldset', 'field');
  const row = node('div', 'weekday-group');
  const toggles = TOPICS.map((topic) => {
    const control = node('button', 'weekday', topic.label);
    control.type = 'button';
    control.title = topic.hint;
    control.setAttribute('aria-pressed', String(selected.includes(topic.key)));
    control.addEventListener('click', () => {
      control.setAttribute('aria-pressed', String(control.getAttribute('aria-pressed') !== 'true'));
    });
    row.append(control);
    return control;
  });
  add(group, node('legend', 'field-label', 'Topics'), row, node('p', 'field-hint', 'The fixed shelves. Tags below are yours.'));
  return {
    element: group,
    pressed: () => TOPICS.filter((_, index) => toggles[index].getAttribute('aria-pressed') === 'true').map((topic) => topic.key),
  };
}

/** `a`, `a and b`, `a, b and c` — for the lookup's "Filled in …" line. */
function listText(items) {
  if (items.length < 2) return items[0] || '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

function editSource(ctx, source = null, data = null, { focus = '' } = {}) {
  const { node, add, field } = ctx;
  const form = node('form', 'dialog-form');

  const link = field('Link', {
    type: 'url',
    value: source?.url || '',
    placeholder: 'https://',
    maxLength: LIMITS.url,
    hint: 'Paste a YouTube, podcast or article link. Corpus fills in what it can.',
  });
  const lookupNote = node('p', 'field-hint');
  lookupNote.setAttribute('role', 'status');
  link.append(lookupNote);
  const fetchDetails = ctx.button('Fetch details', { size: 'sm', onClick: () => lookup() });
  const linkRow = add(node('div', 'field-row knowledge-link-row'), link, fetchDetails);

  const title = field('Title', { value: source?.title || '', required: true, maxLength: LIMITS.title });
  const kind = field('Kind', { options: SOURCE_KINDS.map((item) => ({ value: item.key, label: item.label })), value: source?.kind || 'article' });
  const creator = field('Creator', { value: source?.creator || '', placeholder: 'Author, channel or show', maxLength: LIMITS.creator });
  const kindRow = add(node('div', 'field-row'), kind, creator);

  const topics = topicGroup(ctx, Array.isArray(source?.topics) ? source.topics : []);

  const tags = field('Tags', { value: (source?.tags || []).join(', '), hint: 'Comma separated, e.g. creatine, timing' });
  const suggestions = node('datalist');
  suggestions.id = 'knowledge-tag-suggestions';
  for (const entry of tagCounts(data?.sources || []).slice(0, TAG_SUGGESTIONS)) suggestions.append(node('option', '', entry.tag));
  tags.control.setAttribute('list', suggestions.id);
  tags.append(suggestions);

  const published = field('Published', { type: 'date', value: source?.published_on || '' });
  const duration = field('Duration (min)', { type: 'number', value: source?.duration_minutes ?? '' });
  duration.control.min = '1';
  duration.control.step = '1';
  duration.control.max = String(LIMITS.duration);
  const dateRow = add(node('div', 'field-row'), published, duration);

  const status = field('Status', { options: SOURCE_STATUSES.map((item) => ({ value: item.key, label: item.label })), value: source?.status || 'unread' });
  const rating = field('Rating', {
    options: [{ value: '', label: 'Not rated' }, ...[1, 2, 3, 4, 5].map((value) => ({ value: String(value), label: `${value} ★` }))],
    value: source?.rating == null ? '' : String(source.rating),
  });
  const stateRow = add(node('div', 'field-row'), status, rating);

  const summary = field('Summary', { tag: 'textarea', value: source?.summary || '', maxLength: LIMITS.summary, hint: 'What it says, in a few lines. Markdown works.' });
  const notes = field('Notes', { tag: 'textarea', value: source?.notes || '', maxLength: LIMITS.notes, hint: 'Your own takeaways' });

  // An existing source keeps the kind the user chose for it; a new one follows
  // the link until the user picks a kind by hand.
  let kindTouched = Boolean(source);
  kind.control.addEventListener('change', () => { kindTouched = true; });
  link.control.addEventListener('input', () => {
    if (kindTouched) return;
    const detected = detectKind(link.control.value);
    if (detected) kind.control.value = detected;
  });

  async function lookup() {
    lookupNote.textContent = '';
    const url = link.control.value.trim();
    if (!url) { lookupNote.textContent = 'Paste a link first.'; return; }
    ctx.setBusy(fetchDetails, true);
    try {
      const result = await ctx.api('/api/knowledge/lookup', { method: 'POST', body: JSON.stringify({ url }) });
      // A lookup only ever fills a gap: nothing the user typed is overwritten.
      const filled = [];
      const fill = (label, control, value) => {
        if (value == null || value === '' || control.value.trim()) return;
        control.value = String(value);
        filled.push(label);
      };
      fill('title', title.control, result.title);
      fill('creator', creator.control, result.creator);
      fill('the published date', published.control, result.published_on);
      fill('the duration', duration.control, result.duration_minutes);
      if (!kindTouched && result.kind) kind.control.value = result.kind;
      lookupNote.textContent = filled.length
        ? `Filled in ${listText(filled)} from the page.`
        : result.via === 'none'
          ? 'Couldn’t read that page; fill it in by hand.'
          : 'Nothing new to fill in; what it found is already set.';
    } catch (failure) {
      lookupNote.textContent = failure.message || 'Couldn’t read that page; fill it in by hand.';
    } finally {
      if (fetchDetails.isConnected) ctx.setBusy(fetchDetails, false);
    }
  }

  const error = node('p', 'form-error');
  error.setAttribute('role', 'alert');
  const save = ctx.button(source ? 'Save source' : 'Add source', { variant: 'primary', type: 'submit' });
  add(form,
    linkRow, title, kindRow, topics.element, tags, dateRow, stateRow, summary, notes,
    error,
    add(node('div', 'dialog-actions'), ctx.button('Cancel', { onClick: ctx.closeDialog }), save));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    error.textContent = '';
    // Every field goes on the wire: the route treats a present key as a
    // replacement, so a cleared field clears the stored one. `summary_by` is
    // the server's to decide and is never sent.
    const body = {
      ...(source ? { id: source.id } : {}),
      url: link.control.value.trim() || null,
      title: title.control.value.trim(),
      kind: kind.control.value,
      creator: creator.control.value.trim(),
      topics: topics.pressed(),
      tags: tags.control.value,
      published_on: published.control.value || null,
      duration_minutes: duration.control.value === '' ? null : Number(duration.control.value),
      status: status.control.value,
      rating: rating.control.value === '' ? null : Number(rating.control.value),
      summary: summary.control.value,
      notes: notes.control.value,
    };
    ctx.setBusy(save, true);
    try {
      await saveSource(ctx, body);
      ctx.closeDialog();
      invalidateKnowledge();
      await ctx.refresh();
      ctx.toast(source ? 'Source saved' : 'Source added', 'It is stored locally with your training data.');
    } catch (failure) {
      error.textContent = failure.message;
      ctx.setBusy(save, false);
    }
  });

  ctx.openDialog('Source', source ? source.title || 'Untitled source' : 'New source', form);
  // Capture starts at the link; only an existing source without one starts at
  // the title, and "Add summary" starts where it says it will.
  const first = focus === 'summary' ? summary : source && !source.url ? title : link;
  first.control.focus();
}

/* --------------------------------------------------------------- queue view */

function queueStatCards(ctx, stats) {
  const { formatDuration, formatNumber, plural } = ctx.format;
  return ctx.add(ctx.node('div', 'stat-grid'),
    ctx.statCard('Unread', formatNumber(stats.unread), {
      suffix: stats.unknownDurations ? `${formatNumber(stats.unknownDurations)} without a duration` : '',
    }),
    ctx.statCard('Time to catch up', formatDuration(stats.minutes), { suffix: 'of unread sources with a duration' }),
    ctx.statCard('Read this month', formatNumber(stats.readThisMonth), {
      suffix: stats.readThisMonth ? plural(stats.readThisMonth, 'source') : 'nothing finished yet',
    }));
}

/** The `.today-row` shape, with the kind glyph in front of the title. */
function queueRow(ctx, source, { meta, actions }) {
  const { node, add } = ctx;
  const glyph = node('span', 'knowledge-row-glyph', kindEntry(source.kind).glyph);
  glyph.setAttribute('aria-hidden', 'true');
  glyph.title = kindEntry(source.kind).label;
  const main = add(node('div', 'today-row-main'), node('strong', '', source.title || 'Untitled source'), node('p', 'note', meta));
  return add(node('div', 'today-row'), glyph, main, add(node('div', 'today-row-actions'), actions));
}

function upNextPanel(ctx, data) {
  const { node, add } = ctx;
  const { dateLabel, formatDuration, plural } = ctx.format;
  const unread = filterSources(data.sources, { status: 'unread', kind: queue.kind });
  // `oldest` is the one order `sortSources` does not offer, and it is the
  // point of a queue: the thing you saved first is the thing you owe yourself.
  const rows = queue.sort === 'oldest' ? sortSources(unread, 'added').reverse() : sortSources(unread, queue.sort);
  const header = ctx.panelHeader('Up next', plural(rows.length, 'source'));
  if (!rows.length) {
    return panel(ctx, header, ctx.emptyState({
      title: 'Nothing queued',
      copy: 'Everything you saved has been read. Add a source from the Library.',
      icon: '◈',
      compact: true,
    }));
  }
  const list = node('div', 'today-list');
  for (const source of rows) {
    const mark = ctx.button('Mark as read', {
      size: 'sm',
      onClick: () => write(ctx, mark, {
        run: () => saveSource(ctx, { id: source.id, status: 'read' }),
        title: 'Source marked as read',
        message: source.title,
      }),
    });
    list.append(queueRow(ctx, source, {
      meta: [source.creator, source.duration_minutes ? formatDuration(source.duration_minutes) : '', `saved ${dateLabel(source.created_at)}`]
        .filter(Boolean).join(' · '),
      actions: [openLink(ctx, source.url), mark],
    }));
  }
  return panel(ctx, header, list);
}

function recentlyReadPanel(ctx, data) {
  const { node, add } = ctx;
  const { dateLabel } = ctx.format;
  const rows = data.sources
    .filter((source) => source.read_at)
    .sort((a, b) => String(b.read_at).localeCompare(String(a.read_at)))
    .slice(0, RECENT_READS);
  if (!rows.length) return null;
  const list = node('div', 'today-list');
  for (const source of rows) {
    // A source you have read but not written up is the one worth a nudge.
    const action = String(source.summary || '').trim()
      ? node('span', 'today-status', 'Summary written')
      : ctx.button('Add summary', { variant: 'ghost', size: 'sm', onClick: () => editSource(ctx, source, data, { focus: 'summary' }) });
    list.append(queueRow(ctx, source, { meta: `read ${dateLabel(source.read_at)}`, actions: [action] }));
  }
  return panel(ctx, ctx.panelHeader('Recently read', 'What you have finished, newest first'), list);
}

function queueBody(ctx, data) {
  const stats = queueStats(data.sources, localDateKey(new Date()));
  return [queueStatCards(ctx, stats), upNextPanel(ctx, data), recentlyReadPanel(ctx, data)].filter(Boolean);
}

export function renderKnowledgeQueue(ctx) {
  const { node, add } = ctx;
  syncMode(ctx);
  const view = node('section', 'view section-page knowledge-view');
  const body = node('div', 'panel-stack');
  const options = {
    view,
    body,
    fill: (data) => body.replaceChildren(...queueBody(ctx, data)),
    cached: () => cachedKnowledge(ctx),
    load: () => loadKnowledge(ctx),
    loadingCopy: 'Opening your queue…',
    failTitle: 'Couldn’t load your library',
  };
  const kind = ctx.field('Kind', { options: kindOptions(), value: queue.kind });
  const sort = ctx.field('Sort', { options: QUEUE_SORT_OPTIONS, value: queue.sort });
  kind.control.addEventListener('change', () => { queue.kind = kind.control.value; loadBody(ctx, options); });
  sort.control.addEventListener('change', () => { queue.sort = sort.control.value; loadBody(ctx, options); });
  add(view, ctx.heading(
    'Knowledge',
    'Queue',
    'What you saved but have not gotten to yet.',
    kind,
    sort,
  ), body);
  loadBody(ctx, options);
  return view;
}
