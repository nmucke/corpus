import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createService } from '../server/service.js';
import { validateSource, summaryAuthor, nextReadAt, validateContent, knowledgeMarkdown } from '../server/knowledge.js';

const meta = (dataDir, key) => { const db = new DatabaseSync(path.join(dataDir, 'corpus.sqlite')); try { return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null; } finally { db.close(); } };

async function withService(t, fetchImpl = async () => { throw new Error('not called'); }) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'corpus-knowledge-'));
  const service = await createService({ dataDir, fetchImpl });
  // Some tests close the service themselves to reopen the data directory.
  t.after(async () => { try { service.close(); } catch { /* already closed */ } await rm(dataDir, { recursive: true, force: true }); });
  return { service, dataDir };
}

// `created_at` has millisecond resolution and ties break by id, so a test that
// asserts an order gives each save its own instant.
const tick = () => new Promise((resolve) => { setTimeout(resolve, 2); });

const video = (overrides = {}) => ({ title: 'Creatine, revisited', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', creator: 'Example Channel', ...overrides });

// --- pure helpers ----------------------------------------------------------

test('validateSource fills in the defaults a new source needs', () => {
  const clean = validateSource({ title: '  Creatine, revisited  ', url: 'https://youtu.be/abc12345678?si=token' });
  assert.equal(clean.title, 'Creatine, revisited', 'text is trimmed');
  assert.equal(clean.kind, 'video', 'the kind is detected from the link');
  assert.equal(clean.url, 'https://youtu.be/abc12345678?si=token', 'the link is stored as entered');
  assert.equal(clean.url_key, 'youtube:abc12345678', 'and the dedupe key drops the share token');
  assert.deepEqual([clean.creator, clean.summary, clean.notes], ['', '', '']);
  assert.deepEqual([clean.published_on, clean.duration_minutes, clean.rating], [null, null, null]);
  assert.deepEqual([clean.topics, clean.tags], [[], []]);
  assert.equal(clean.status, 'unread');
  assert.equal(validateSource({ title: 'A book' }).kind, 'other', 'a source without a link is other');
  assert.equal(validateSource({ title: 'A book', kind: 'book', url: 'https://www.youtube.com/watch?v=x' }).kind, 'book', 'an explicit kind wins over detection');
  assert.equal(validateSource({ title: 'A talk', url: '' }).url, null, 'an empty link is simply absent');
  assert.equal(validateSource({ title: 'A talk', url: null }).url_key, null);
});

test('validateSource orders topics, normalises tags, and rejects what it cannot store', () => {
  const clean = validateSource({ title: 'X', topics: ['supplements', 'training', 'supplements'], tags: ' Creatine , timing, CREATINE , !! ' });
  assert.deepEqual(clean.topics, ['training', 'supplements'], 'catalog order, duplicates dropped');
  assert.deepEqual(clean.tags, ['creatine', 'timing']);
  assert.deepEqual(validateSource({ title: 'X', tags: ['A Tag', 'a-tag'] }).tags, ['a-tag'], 'tags that normalise to the same thing are one tag');

  const rejected = [
    [{}, 'a missing title'],
    [{ title: '   ' }, 'an empty title'],
    [{ title: 'x'.repeat(201) }, 'a title over 200 chars'],
    [{ title: 'X', creator: 'x'.repeat(161) }, 'a creator over 160 chars'],
    [{ title: 'X', summary: 'x'.repeat(8001) }, 'a summary over 8000 chars'],
    [{ title: 'X', notes: 'x'.repeat(8001) }, 'notes over 8000 chars'],
    [{ title: 'X', url: 'javascript:alert(1)' }, 'a javascript link'],
    [{ title: 'X', url: 'ftp://example.com/x' }, 'an ftp link'],
    [{ title: 'X', url: 'not a url' }, 'a link that does not parse'],
    [{ title: 'X', url: `https://example.com/${'x'.repeat(2100)}` }, 'a link over 2048 chars'],
    [{ title: 'X', kind: 'tweet' }, 'an unknown kind'],
    [{ title: 'X', status: 'later' }, 'an unknown status'],
    [{ title: 'X', topics: ['training', 'cardio'] }, 'an unknown topic'],
    [{ title: 'X', topics: 'training' }, 'topics that are not a list'],
    [{ title: 'X', published_on: '2026-13-02' }, 'an impossible month'],
    [{ title: 'X', published_on: '2026-02-30' }, 'a day that does not exist in that month'],
    [{ title: 'X', published_on: '2025-02-29' }, 'a leap day in a common year'],
    [{ title: 'X', published_on: 'yesterday' }, 'a published date that is not YYYY-MM-DD'],
    [{ title: 'X', duration_minutes: 0 }, 'a zero duration'],
    [{ title: 'X', duration_minutes: -5 }, 'a negative duration'],
    [{ title: 'X', duration_minutes: 12.5 }, 'a fractional duration'],
    [{ title: 'X', duration_minutes: 100_001 }, 'a duration over the maximum'],
    [{ title: 'X', rating: 0 }, 'a rating below one'],
    [{ title: 'X', rating: 6 }, 'a rating above five'],
    [{ title: 'X', rating: 3.5 }, 'a fractional rating'],
    ['not an object', 'a body that is not an object'],
  ];
  for (const [body, why] of rejected) assert.throws(() => validateSource(body), { code: 'validation' }, why);
});

test('validateSource replaces only the keys a partial update carries', () => {
  const existing = { kind: 'video', title: 'Creatine, revisited', url: 'https://youtu.be/abc12345678', creator: 'Example Channel', published_on: '2026-01-02', duration_minutes: 18, topics: ['training'], tags: ['creatine'], summary: 'Take it.', notes: 'Mine', rating: 4, status: 'unread' };
  const patched = validateSource({ id: 'x', status: 'read' }, { existing });
  assert.equal(patched.status, 'read');
  assert.deepEqual([patched.title, patched.creator, patched.summary, patched.notes], ['Creatine, revisited', 'Example Channel', 'Take it.', 'Mine']);
  assert.deepEqual([patched.topics, patched.tags], [['training'], ['creatine']]);
  assert.deepEqual([patched.published_on, patched.duration_minutes, patched.rating, patched.kind], ['2026-01-02', 18, 4, 'video']);
  assert.equal(patched.url_key, 'youtube:abc12345678', 'the dedupe key is recomputed from the kept link');

  assert.deepEqual(validateSource({ tags: [] }, { existing }).tags, [], 'an empty array clears the tags');
  assert.deepEqual(validateSource({ topics: [] }, { existing }).topics, []);
  assert.equal(validateSource({ url: null }, { existing }).url, null, 'null clears the link');
  assert.equal(validateSource({ url: null }, { existing }).url_key, null);
  assert.equal(validateSource({ rating: null }, { existing }).rating, null);
  assert.equal(validateSource({ duration_minutes: '' }, { existing }).duration_minutes, null);
  assert.equal(validateSource({ published_on: '' }, { existing }).published_on, null);
  assert.throws(() => validateSource({ title: '' }, { existing }), { code: 'validation' }, 'a title that is sent must still be a title');
});

test('summaryAuthor records who wrote the text that is actually stored', () => {
  assert.equal(summaryAuthor('', null, 'user'), null, 'an empty summary has no author');
  assert.equal(summaryAuthor('   ', null, 'assistant'), 'assistant', 'whitespace is the caller\'s problem; validateSource trims first');
  assert.equal(summaryAuthor('New text', null, 'user'), 'user');
  assert.equal(summaryAuthor('New text', null, 'assistant'), 'assistant');
  const previous = { summary: 'Draft text', summary_by: 'assistant' };
  assert.equal(summaryAuthor('Draft text', previous, 'user'), 'assistant', 'saving a rating does not relabel an untouched draft');
  assert.equal(summaryAuthor('Edited text', previous, 'user'), 'user', 'editing the text makes it the user\'s');
  assert.equal(summaryAuthor('', previous, 'user'), null, 'clearing the summary clears its author');
  assert.equal(summaryAuthor('New text', null, 'nobody'), 'user', 'an unknown author is the user');
});

test('nextReadAt sets read_at once and only unread clears it', () => {
  const now = '2026-09-16T10:00:00.000Z';
  const earlier = '2026-05-01T08:00:00.000Z';
  assert.equal(nextReadAt('unread', null, now), null, 'a new unread source has never been read');
  assert.equal(nextReadAt('read', null, now), now, 'a source saved as read is read now');
  assert.equal(nextReadAt('read', { status: 'unread', read_at: null }, now), now);
  assert.equal(nextReadAt('read', { status: 'archived', read_at: earlier }, now), earlier, 'the first reading keeps its instant');
  assert.equal(nextReadAt('read', { status: 'read', read_at: earlier }, now), earlier, 'an unchanged status changes nothing');
  assert.equal(nextReadAt('unread', { status: 'read', read_at: earlier }, now), null);
  assert.equal(nextReadAt('archived', { status: 'read', read_at: earlier }, now), earlier, 'archiving keeps the reading');
  assert.equal(nextReadAt('archived', { status: 'unread', read_at: null }, now), null);
});

test('validateContent trims only trailing whitespace and defaults the origin', () => {
  assert.deepEqual(validateContent({ text: '  Indented line  \n\n  ' }), { text: '  Indented line', origin: 'user' });
  assert.deepEqual(validateContent({}), { text: '', origin: 'user' }, 'an absent text is the removal');
  assert.deepEqual(validateContent({ text: 'x', origin: 'fetch' }), { text: 'x', origin: 'fetch' });
  assert.equal(validateContent({ text: 'x', origin: '' }).origin, 'user');
  for (const body of [{ text: 'x'.repeat(1_000_001) }, { text: 42 }, { text: 'x', origin: 'scraper' }, 'nope']) {
    assert.throws(() => validateContent(body), { code: 'validation' }, JSON.stringify(body));
  }
});

test('knowledgeMarkdown lists the live library first and archived sources last', () => {
  const source = (overrides) => ({ kind: 'video', title: 'A', creator: '', url: null, published_on: null, duration_minutes: null, topics: [], tags: [], summary: '', summary_by: null, notes: '', rating: null, status: 'unread', has_content: false, content_chars: 0, ...overrides });
  assert.match(knowledgeMarkdown({ mode: 'demo', sources: [] }), /Demo data/);
  assert.match(knowledgeMarkdown({ mode: 'live', sources: [] }), /- No sources yet/);
  const output = knowledgeMarkdown({
    mode: 'live',
    sources: [
      source({ title: 'Creatine, revisited', creator: 'Example Channel', url: 'https://example.com/a', published_on: '2026-01-02', duration_minutes: 18, topics: ['training', 'supplements'], tags: ['creatine'], summary: 'Take it daily.', summary_by: 'assistant', notes: 'Mine', rating: 4, status: 'read', has_content: true, content_chars: 120 }),
      source({ title: 'Old post', status: 'archived' }),
    ],
  });
  assert.match(output, /^# Knowledge$/m);
  assert.match(output, /^## Creatine, revisited$/m);
  assert.match(output, /- Kind: Video/);
  assert.match(output, /- Creator: Example Channel/);
  assert.match(output, /- Link: https:\/\/example\.com\/a/);
  assert.match(output, /- Published: 2026-01-02/);
  assert.match(output, /- Duration: 18 min/);
  assert.match(output, /- Topics: Training, Supplements/);
  assert.match(output, /- Tags: creatine/);
  assert.match(output, /- Rating: ★★★★☆ \(4\/5\)/);
  assert.match(output, /- Status: read/);
  assert.match(output, /- Full text: 120 characters/);
  assert.match(output, /### Summary \(assistant draft\)/);
  assert.match(output, /Take it daily\./);
  assert.match(output, /### Notes/);
  assert.ok(output.indexOf('## Archived') < output.indexOf('## Old post'), 'archived sources follow the Archived heading');
  assert.ok(output.indexOf('## Creatine, revisited') < output.indexOf('## Archived'));
});

// --- service ---------------------------------------------------------------

test('a source is created, read back, and listed newest first', async (t) => {
  const { service } = await withService(t);
  assert.deepEqual(service.getKnowledge(), { mode: 'demo', sources: [], tags: [] });
  const first = await service.saveKnowledgeSource(video({ topics: ['supplements'], tags: 'creatine, timing', summary: 'Take it daily.', rating: 4, duration_minutes: 18, published_on: '2026-01-02' }));
  assert.equal(first.kind, 'video');
  assert.equal(first.host, 'youtube.com');
  assert.equal(first.summary_by, 'user');
  assert.deepEqual([first.status, first.read_at, first.has_content, first.content_chars], ['unread', null, false, 0]);
  const readOnCreate = await service.saveKnowledgeSource({ title: 'Already watched', status: 'read' });
  assert.ok(readOnCreate.read_at, 'a source saved as read on creation carries its reading instant');
  await service.deleteKnowledgeSource(readOnCreate.id);
  assert.ok(!Object.hasOwn(first, 'topics_json') && !Object.hasOwn(first, 'url_key'), 'the stored shape never leaks');
  assert.deepEqual(service.getKnowledgeSource(first.id), first);

  await tick();
  const second = await service.saveKnowledgeSource({ title: 'Sleep and strength', kind: 'podcast' });
  const library = service.getKnowledge();
  assert.deepEqual(library.sources.map((source) => source.title), ['Sleep and strength', 'Creatine, revisited'], 'newest saved first');
  assert.deepEqual(library.tags, [{ tag: 'creatine', count: 1 }, { tag: 'timing', count: 1 }]);
  assert.equal(library.mode, 'demo');
  assert.deepEqual([second.url, second.host, second.kind], [null, '', 'podcast']);

  assert.ok(!Object.hasOwn(service.getState(), 'knowledge'), 'the library does not ride on /api/state');
  assert.throws(() => service.getKnowledgeSource('nope'), { code: 'not_found', status: 404 });
  assert.throws(() => service.getKnowledgeSource(''), { code: 'validation' });
  await assert.rejects(service.saveKnowledgeSource({ id: 'nope', title: 'X' }), { code: 'not_found', status: 404 });
});

test('a partial update keeps the fields it does not mention, and tags are replaced', async (t) => {
  const { service } = await withService(t);
  const source = await service.saveKnowledgeSource(video({ topics: ['training'], tags: 'creatine', summary: 'Take it daily.', rating: 4, notes: 'Mine' }));
  const rated = await service.saveKnowledgeSource({ id: source.id, rating: 5 });
  assert.deepEqual([rated.title, rated.creator, rated.summary, rated.notes, rated.url], [source.title, source.creator, source.summary, source.notes, source.url]);
  assert.deepEqual([rated.topics, rated.tags, rated.rating], [['training'], ['creatine'], 5]);
  assert.equal(rated.created_at, source.created_at, 'the created instant survives an edit');
  assert.notEqual(rated.updated_at, undefined);

  const retagged = await service.saveKnowledgeSource({ id: source.id, tags: ['Sleep', 'sleep', 'recovery'] });
  assert.deepEqual(retagged.tags, ['recovery', 'sleep'], 'tags come back sorted, deduped and normalised');
  assert.deepEqual(service.getKnowledge().tags, [{ tag: 'recovery', count: 1 }, { tag: 'sleep', count: 1 }], 'the replaced tag is gone from the index');
  assert.deepEqual((await service.saveKnowledgeSource({ id: source.id, tags: [] })).tags, []);
  assert.deepEqual(service.getKnowledge().tags, []);

  const cleared = await service.saveKnowledgeSource({ id: source.id, url: null });
  assert.deepEqual([cleared.url, cleared.host], [null, '']);
  await assert.rejects(service.saveKnowledgeSource({ id: source.id, topics: ['cardio'] }), { code: 'validation' });
});

test('the same link cannot be saved twice in one mode, whichever way it is written', async (t) => {
  const { service } = await withService(t);
  const first = await service.saveKnowledgeSource(video());
  await assert.rejects(
    service.saveKnowledgeSource({ title: 'Same video, share link', url: 'https://youtu.be/dQw4w9WgXcQ?si=abc' }),
    { code: 'duplicate_url', status: 409, message: 'This link is already in your library as "Creatine, revisited".' },
    'a share link and a watch link are the same video',
  );
  assert.equal(service.getKnowledge().sources.length, 1, 'nothing was written');

  const other = await service.saveKnowledgeSource({ title: 'Something else', url: 'https://example.com/post' });
  await assert.rejects(service.saveKnowledgeSource({ id: other.id, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&feature=share' }), { code: 'duplicate_url', status: 409 }, 'an edit cannot collide either');
  assert.equal(service.getKnowledgeSource(other.id).url, 'https://example.com/post', 'the rejected edit changed nothing');
  assert.equal((await service.saveKnowledgeSource({ id: first.id, url: first.url, title: 'Renamed' })).title, 'Renamed', 'a source never collides with itself');
  // Tracking parameters are not part of the key, so the same article twice is one article.
  await assert.rejects(service.saveKnowledgeSource({ title: 'Tracked', url: 'https://example.com/post?utm_source=newsletter' }), { code: 'duplicate_url', status: 409 });
  // Two sources without a link never collide: the unique index skips nulls.
  await service.saveKnowledgeSource({ title: 'A book' });
  await service.saveKnowledgeSource({ title: 'Another book' });

  await service.setDemo(false);
  const live = await service.saveKnowledgeSource(video({ title: 'Same video, live mode' }));
  assert.equal(live.title, 'Same video, live mode', 'the other mode has its own library');
  assert.equal(service.getKnowledge().sources.length, 1);
  await service.setDemo(true);
  assert.equal(service.getKnowledge().sources.length, 4);
});

test('status changes record and clear read_at, and an assistant summary keeps its provenance', async (t) => {
  const { service } = await withService(t);
  const source = await service.saveKnowledgeSource(video());
  assert.equal(source.read_at, null);
  const read = await service.saveKnowledgeSource({ id: source.id, status: 'read' });
  assert.ok(read.read_at, 'marking as read stamps the instant');
  const again = await service.saveKnowledgeSource({ id: source.id, status: 'read', rating: 5 });
  assert.equal(again.read_at, read.read_at, 'saving again does not move it');
  const archived = await service.saveKnowledgeSource({ id: source.id, status: 'archived' });
  assert.equal(archived.read_at, read.read_at, 'archiving keeps the reading');
  const unread = await service.saveKnowledgeSource({ id: source.id, status: 'unread' });
  assert.equal(unread.read_at, null, 'only unread clears it');

  const drafted = await service.saveKnowledgeSource({ id: source.id, summary: 'A drafted summary.' }, { author: 'assistant' });
  assert.equal(drafted.summary_by, 'assistant');
  assert.equal((await service.saveKnowledgeSource({ id: source.id, rating: 3 })).summary_by, 'assistant', 'an unrelated edit leaves the draft labelled');
  assert.equal((await service.saveKnowledgeSource({ id: source.id, summary: 'My own words.' })).summary_by, 'user', 'editing the text claims it');
  assert.equal((await service.saveKnowledgeSource({ id: source.id, summary: '' })).summary_by, null);
});

test('searchKnowledge pages the shared filter and follows the status rules', async (t) => {
  const { service } = await withService(t);
  const titles = ['Alpha creatine', 'Beta creatine', 'Gamma sleep', 'Delta creatine', 'Epsilon sleep'];
  const saved = [];
  for (const title of titles) {
    saved.push(await service.saveKnowledgeSource({ title, kind: title.includes('sleep') ? 'podcast' : 'video', topics: title.includes('sleep') ? ['recovery'] : ['supplements'], tags: title.includes('sleep') ? 'sleep' : 'creatine' }));
    await tick();
  }
  await service.saveKnowledgeSource({ id: saved[0].id, status: 'read' });
  await service.saveKnowledgeSource({ id: saved[1].id, status: 'archived' });

  const all = service.searchKnowledge({});
  assert.deepEqual(all.items.map((item) => item.title), ['Epsilon sleep', 'Delta creatine', 'Gamma sleep', 'Alpha creatine'], 'the default status is unread and read, newest first');
  assert.deepEqual(all.page, { offset: 0, limit: 10, total: 4, nextOffset: null });
  assert.equal(service.searchKnowledge({ status: 'all' }).page.total, 5);
  assert.equal(service.searchKnowledge({ status: 'archived' }).items[0].title, 'Beta creatine');
  assert.equal(service.searchKnowledge({ status: 'read' }).items[0].title, 'Alpha creatine');
  assert.equal(service.searchKnowledge({ status: 'unread' }).page.total, 3);
  assert.equal(service.searchKnowledge({ query: 'creatine' }).page.total, 2, 'the archived one is out of the default status');
  assert.equal(service.searchKnowledge({ query: 'creatine', status: 'all' }).page.total, 3);
  assert.equal(service.searchKnowledge({ topic: 'recovery' }).page.total, 2);
  assert.equal(service.searchKnowledge({ tag: 'sleep' }).page.total, 2);
  assert.equal(service.searchKnowledge({ kind: 'podcast' }).page.total, 2);
  assert.equal(service.searchKnowledge({ query: 'nothing here' }).page.total, 0);

  const firstPage = service.searchKnowledge({ status: 'all', limit: 2 });
  assert.deepEqual(firstPage.page, { offset: 0, limit: 2, total: 5, nextOffset: 2 });
  const lastPage = service.searchKnowledge({ status: 'all', limit: 2, offset: 4 });
  assert.deepEqual(lastPage.page, { offset: 4, limit: 2, total: 5, nextOffset: null });
  assert.equal(lastPage.items.length, 1);
  assert.equal(service.searchKnowledge({ limit: 900 }).page.limit, 50, 'the limit is clamped');
  assert.equal(service.searchKnowledge({ limit: 0 }).page.limit, 1);
  assert.equal(service.searchKnowledge({ offset: -5 }).page.offset, 0);
  assert.equal(service.searchKnowledge({ limit: 'many' }).page.limit, 10);
});

test('full text is stored apart from the row, upserted, cleared, and cascaded', async (t) => {
  const { service } = await withService(t);
  const source = await service.saveKnowledgeSource(video());
  assert.deepEqual(service.getKnowledgeContent(source.id), { source_id: source.id, text: '', origin: null, char_count: 0, updated_at: null });

  const saved = await service.saveKnowledgeContent(source.id, { text: 'A transcript.\n\n' });
  assert.equal(saved.text, 'A transcript.');
  assert.equal(saved.char_count, 13);
  assert.equal(saved.origin, 'user');
  assert.ok(saved.updated_at);
  const withContent = service.getKnowledgeSource(source.id);
  assert.deepEqual([withContent.has_content, withContent.content_chars], [true, 13]);
  assert.equal(service.getKnowledge().sources[0].content_chars, 13, 'the list carries the count, never the text');
  assert.ok(!Object.hasOwn(service.getKnowledge().sources[0], 'text'));

  const replaced = await service.saveKnowledgeContent(source.id, { text: 'A fetched transcript.', origin: 'fetch' });
  assert.deepEqual([replaced.origin, replaced.char_count], ['fetch', 21]);

  const cleared = await service.saveKnowledgeContent(source.id, { text: '   ' });
  assert.deepEqual([cleared.text, cleared.origin, cleared.char_count], ['', null, 0], 'empty text removes the row');
  assert.equal(service.getKnowledgeSource(source.id).has_content, false);

  await service.saveKnowledgeContent(source.id, { text: 'Back again.' });
  await assert.rejects(service.saveKnowledgeContent(source.id, { origin: 'scraper', text: 'x' }), { code: 'validation' });
  await assert.rejects(service.saveKnowledgeContent('nope', { text: 'x' }), { code: 'not_found', status: 404 });
  assert.throws(() => service.getKnowledgeContent('nope'), { code: 'not_found', status: 404 });

  const tagged = await service.saveKnowledgeSource({ id: source.id, tags: 'creatine' });
  assert.deepEqual(tagged.tags, ['creatine']);
  assert.deepEqual(await service.deleteKnowledgeSource(source.id), { id: source.id, deleted: true });
  assert.equal(service.getKnowledge().sources.length, 0);
  assert.deepEqual(service.getKnowledge().tags, [], 'the tag rows cascade');
  await assert.rejects(service.deleteKnowledgeSource(source.id), { code: 'not_found', status: 404 });
  await assert.rejects(service.deleteKnowledgeSource(''), { code: 'validation' });
});

test('deleting a source cascades its content out of the database', async (t) => {
  const { service, dataDir } = await withService(t);
  const source = await service.saveKnowledgeSource(video());
  await service.saveKnowledgeContent(source.id, { text: 'A transcript.' });
  await service.deleteKnowledgeSource(source.id);
  const db = new DatabaseSync(path.join(dataDir, 'corpus.sqlite'));
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM knowledge_content').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM knowledge_source_tags').get().n, 0);
  } finally { db.close(); }
});

test('lookupKnowledgeUrl validates the link and passes the service fetch through', async (t) => {
  const calls = [];
  const { service } = await withService(t, async (url) => {
    calls.push(String(url));
    if (String(url).includes('oembed')) return new Response(JSON.stringify({ title: 'Creatine, revisited', author_name: 'Example Channel' }), { headers: { 'content-type': 'application/json' } });
    return new Response('<html><head><meta itemprop="duration" content="PT18M"></head></html>', { headers: { 'content-type': 'text/html' } });
  });
  const result = await service.lookupKnowledgeUrl({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
  assert.deepEqual([result.title, result.creator, result.duration_minutes, result.via, result.kind], ['Creatine, revisited', 'Example Channel', 18, 'oembed', 'video']);
  assert.equal(calls.length, 2, 'oEmbed first, then the page for what is left');
  for (const url of ['', '   ', 'not a url', 'http://127.0.0.1:3210/api/state', `https://example.com/${'x'.repeat(2100)}`, 42, undefined]) {
    await assert.rejects(service.lookupKnowledgeUrl({ url }), { code: 'validation' }, String(url));
  }
  assert.equal(service.getKnowledge().sources.length, 0, 'a lookup stores nothing');
});

test('the export writes knowledge.md alongside the other files', async (t) => {
  const { service, dataDir } = await withService(t);
  await service.saveKnowledgeSource(video({ topics: ['training', 'supplements'], tags: 'creatine', summary: 'Take it daily.', notes: 'Cheap enough.', rating: 4, duration_minutes: 18, published_on: '2026-01-02', status: 'read' }));
  const archived = await service.saveKnowledgeSource({ title: 'Old post', url: 'https://example.com/old' });
  await service.saveKnowledgeSource({ id: archived.id, status: 'archived' });
  const result = await service.exportMarkdown();
  assert.deepEqual(result.files, ['exports/workouts.md', 'exports/routines.md', 'exports/overview.md', 'exports/programs.md', 'exports/metrics.md', 'exports/supplements.md', 'exports/knowledge.md']);
  const output = await readFile(path.join(dataDir, 'exports', 'knowledge.md'), 'utf8');
  assert.match(output, /^# Knowledge$/m);
  assert.match(output, /Demo data/, 'the demo banner says which mode these sources belong to');
  assert.match(output, /^## Creatine, revisited$/m);
  assert.match(output, /- Kind: Video/);
  assert.match(output, /- Topics: Training, Supplements/);
  assert.match(output, /- Rating: ★★★★☆ \(4\/5\)/);
  assert.match(output, /Take it daily\./);
  assert.match(output, /Cheap enough\./);
  assert.ok(output.indexOf('## Archived') < output.indexOf('## Old post'));
});

test('a fresh database records the current schema version and a version 8 one is migrated in place', async (t) => {
  const { service, dataDir } = await withService(t);
  assert.equal(meta(dataDir, 'schema_version'), '10');
  const kept = await service.saveKnowledgeSource(video());
  await service.saveKnowledgeContent(kept.id, { text: 'A transcript.' });
  const program = await service.saveProgram({ title: 'Demo week', description: 'Build consistency', days: [{ label: 'Monday', routineId: service.getState().routines[0].id }] });
  service.close();

  // The shape a version 8 data directory has: no knowledge tables at all.
  const db = new DatabaseSync(path.join(dataDir, 'corpus.sqlite'));
  db.exec('DROP TABLE knowledge_content; DROP TABLE knowledge_source_tags; DROP TABLE knowledge_sources;');
  db.prepare('UPDATE meta SET value = ? WHERE key = ?').run('8', 'schema_version');
  db.close();

  const upgraded = await createService({ dataDir });
  t.after(() => upgraded.close());
  assert.equal(meta(dataDir, 'schema_version'), '10');
  assert.deepEqual(upgraded.getKnowledge(), { mode: 'demo', sources: [], tags: [] });
  assert.equal(upgraded.getState().programs[0].id, program.id, 'the rows that were already there are untouched');
  const after = new DatabaseSync(path.join(dataDir, 'corpus.sqlite'));
  try {
    const indexes = after.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'knowledge%'").all().map((row) => row.name).sort();
    assert.deepEqual(indexes, ['knowledge_sources_by_mode', 'knowledge_sources_url', 'knowledge_tags_by_tag']);
  } finally { after.close(); }
  const resaved = await upgraded.saveKnowledgeSource(video());
  assert.equal(resaved.title, 'Creatine, revisited', 'the migrated tables take writes');
});

test('a data directory from a newer Corpus is refused rather than downgraded', async (t) => {
  const { service, dataDir } = await withService(t);
  service.close();
  const db = new DatabaseSync(path.join(dataDir, 'corpus.sqlite'));
  db.prepare('UPDATE meta SET value = ? WHERE key = ?').run('11', 'schema_version');
  db.close();
  await assert.rejects(createService({ dataDir }), { code: 'schema_version' });
});
