import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ASSISTANT_TOOLS, AssistantToolError, callAssistantTool, entityHash } from '../server/assistant-tools.js';
import { MCP_TOOLS } from '../server/mcp.js';
import { createService } from '../server/service.js';

const routine = {
  id: 'r1', title: 'Lower', notes: 'Private notes that are still bounded.', exercises: [{ index: 0, title: 'Squat', exercise_template_id: 'e1', notes: 'brace', rest_seconds: 120, sets: Array.from({ length: 12 }, (_, index) => ({ index, type: 'normal', weight_kg: 100, reps: 5 })) }],
};
const program = { id: 'p1', title: 'Three days', description: 'Consistent work', start_date: null, duration_weeks: null, days: [{ label: 'Monday', routineId: 'r1' }] };
const state = {
  mode: 'live', settings: { hasApiKey: true, privateToken: 'do-not-leak' }, trainingProfile: { summary: 'Intermediate lifter', goals: ['strength'] }, exerciseTemplates: [{ id: 'e1', title: 'Barbell Squat', primary_muscle_group: 'quadriceps', secondary_muscle_groups: ['glutes'], equipment: 'Barbell', type: 'weight_reps' }], routines: [routine], programs: [program], workouts: [{ id: 'w1', routine_id: 'r1', start_time: new Date().toISOString(), exercises: [{ exercise_template_id: 'e1', sets: [{ weight_kg: 100, reps: 5, type: 'normal' }] }] }], proposals: [{ id: '11111111-1111-4111-8111-111111111111', revision: 1, status: 'draft', title: 'Draft' }],
};
function service(overrides = {}) { return { getState: () => state, getProposal: async (id) => id === 'x' ? { id: 'x', revision: 2, feedback: 'keep it easy' } : null, submitProposal: async (draft) => ({ id: draft.id ?? '22222222-2222-4222-8222-222222222222', revision: 1, status: 'draft', title: draft.title, internal: 'excluded' }), ...overrides }; }

const librarySource = {
  id: 's1', kind: 'video', title: 'Creatine, reviewed', creator: 'Dr Example', host: 'youtube.com', url: 'https://www.youtube.com/watch?v=abc',
  published_on: '2026-01-02', duration_minutes: 42, topics: ['supplements'], tags: ['creatine'], summary: 'S'.repeat(400), summary_by: 'user',
  notes: 'N'.repeat(30), rating: 4, status: 'read', read_at: null, has_content: true, content_chars: 50, created_at: 'a', updated_at: 'b',
};
function library(overrides = {}) {
  const calls = [];
  const stub = service({
    searchKnowledge: (args) => { calls.push(args); return { items: [librarySource], page: { offset: args.offset, limit: args.limit, total: 1, nextOffset: null } }; },
    getKnowledgeSource: (id) => { if (id === librarySource.id) return librarySource; const error = new Error('Source was not found.'); error.code = 'not_found'; error.status = 404; throw error; },
    getKnowledgeContent: () => ({ source_id: librarySource.id, text: 'C'.repeat(50), origin: 'user', char_count: 50, updated_at: 'b' }),
    ...overrides,
  });
  return { calls, stub };
}

test('assistant tools expose bounded data and no settings secrets', async () => {
  const summary = await callAssistantTool(service(), 'corpus_summary', {});
  assert.equal(summary.profile.summary, 'Intermediate lifter');
  assert.equal(JSON.stringify(summary).includes('do-not-leak'), false);
  const detail = await callAssistantTool(service(), 'corpus_get_routine', { id: 'r1', setLimit: 10 });
  assert.equal(detail.exercises[0].sets.length, 10);
  assert.equal(detail.exercises[0].setPage.nextOffset, 10);
  assert.equal(detail.baseHash, entityHash(routine));
});

test('assistant tools reject unknown arguments and never expose approval tools', async () => {
  await assert.rejects(callAssistantTool(service(), 'corpus_list_routines', { nope: true }), AssistantToolError);
  assert.deepEqual(ASSISTANT_TOOLS.filter((tool) => /approve|decline|publish|settings|sync/i.test(tool.name)), []);
  await assert.rejects(callAssistantTool(service(), 'corpus_submit_proposal', { requestId: 'not-a-uuid', title: 'x', rationale: 'y', routines: [], programs: [] }), AssistantToolError);
});

test('proposal submission returns only a review acknowledgement and fixed workflows cannot read paths', async () => {
  const result = await callAssistantTool(service(), 'corpus_submit_proposal', { requestId: '33333333-3333-4333-8333-333333333333', title: 'Draft', rationale: 'Use available data.', routines: [], programs: [{ key: 'p', program: {} }] });
  assert.deepEqual(result, { id: '22222222-2222-4222-8222-222222222222', revision: 1, status: 'draft', title: 'Draft' });
  const workflow = await callAssistantTool(service(), 'corpus_workflow', { name: 'corpus-analyze-training' });
  assert.match(workflow.instructions, /corpus_summary/);
  await assert.rejects(callAssistantTool(service(), 'corpus_workflow', { name: '../private' }), AssistantToolError);
});

test('workout summary uses the same working external-load volume definition as analytics', async () => {
  const now = new Date().toISOString();
  const scopedState = {
    ...state,
    exerciseTemplates: [
      { id: 'load', title: 'Loaded', type: 'weight_reps' },
      { id: 'assist', title: 'Assisted', type: 'assisted' },
      { id: 'cardio', title: 'Cardio', type: 'cardio' },
    ],
    workouts: [{ id: 'summary', start_time: now, exercises: [
      { exercise_template_id: 'load', sets: [{ type: 'warmup', weight_kg: 100, reps: 5 }, { type: 'normal', weight_kg: 100, reps: 5 }] },
      { exercise_template_id: 'assist', sets: [{ type: 'normal', weight_kg: 200, reps: 10 }] },
      { exercise_template_id: 'cardio', sets: [{ type: 'normal', weight_kg: 200, reps: 10 }] },
    ] }],
  };
  const result = await callAssistantTool({ getState: () => scopedState }, 'corpus_workout_summary', { weeks: 1 });
  assert.equal(result.workouts, 1);
  assert.equal(result.workingSets, 3);
  assert.equal(result.externalLoadSets, 1);
  assert.equal(result.volumeKg, 500);
  assert.equal(result.progress.length, 1);
  assert.equal(result.progress[0].workouts, 1);
  assert.equal(result.progress[0].volumeKg, 500);
});

test('profile fields and large proposal entities are retrieved in bounded pages', async () => {
  const constraints = 'x'.repeat(1800);
  const after = { title: 'Large draft', notes: 'n'.repeat(3000), exercises: Array.from({ length: 2 }, (_, index) => ({ title: `Exercise ${index}`, exercise_template_id: 'e1', notes: 'e'.repeat(3000), sets: Array.from({ length: 12 }, () => ({ type: 'normal', weight_kg: 20, reps: 8 })) })) };
  const proposal = { id: 'proposal', revision: 2, status: 'revision_requested', title: 'Draft', rationale: 'r'.repeat(1800), feedback: 'Use less volume.', routines: [{ key: 'new', before: null, after }], programs: [], history: [] };
  const paged = { ...state, trainingProfile: { constraints, goals: '', equipment: '', schedule: '' } };
  const fake = { getState: () => paged, getProposal: async () => proposal };
  const preview = await callAssistantTool(fake, 'corpus_get_profile', {});
  assert.equal(preview.profile.constraintsTruncated, true);
  const profile = await callAssistantTool(fake, 'corpus_get_profile', { field: 'constraints', offset: 1200, limit: 1000 });
  assert.equal(profile.value.length, 600);
  const summary = await callAssistantTool(fake, 'corpus_get_proposal', { id: 'proposal' });
  assert.equal(summary.routineChanges[0].key, 'new');
  const detail = await callAssistantTool(fake, 'corpus_get_proposal', { id: 'proposal', kind: 'routine', index: 0, offset: 1, setOffset: 10, setLimit: 10 });
  assert.equal(detail.entity.after.exercises.length, 1);
  assert.equal(detail.entity.after.exercises[0].sets.length, 2);
  assert.equal(detail.entity.after.exercises[0].setPage.nextOffset, null);
  assert.ok(Buffer.byteLength(JSON.stringify(detail)) <= 12 * 1024);
  const unicode = await callAssistantTool({ getState: () => ({ ...paged, trainingProfile: { constraints: '😀'.repeat(2000) } }) }, 'corpus_get_profile', { field: 'constraints', limit: 2000 });
  assert.equal(unicode.value.length, 2000);
  assert.ok(Buffer.byteLength(JSON.stringify(unicode)) <= 12 * 1024);
  const submit = ASSISTANT_TOOLS.find((tool) => tool.name === 'corpus_submit_proposal').inputSchema;
  assert.equal(submit.properties.routines.items.properties.routine.properties.exercises.items.properties.sets.items.properties.type.type, 'string');
});

test('muscle coverage preserves primary and secondary roles from the shared UI helper', async () => {
  const coverageState = {
    ...state,
    exerciseTemplates: [{ id: 'e1', title: 'Row', primary_muscle_group: 'upper_back', secondary_muscle_groups: ['biceps', 'upper_back'] }],
    routines: [{ id: 'coverage', title: 'Coverage', exercises: [{ exercise_template_id: 'e1', title: 'Row', sets: [{ type: 'warmup' }, { type: 'normal' }, { type: 'normal' }] }] }],
  };
  const result = await callAssistantTool({ getState: () => coverageState }, 'corpus_muscle_coverage', { routineId: 'coverage' });
  assert.deepEqual(result.muscles, [
    { id: 'biceps', label: 'Biceps', primaryExercises: 0, secondaryExercises: 1, primaryWorkingSets: 0, secondaryWorkingSets: 2 },
    { id: 'upper_back', label: 'Upper back', primaryExercises: 1, secondaryExercises: 0, primaryWorkingSets: 2, secondaryWorkingSets: 0 },
  ]);
});

test('paged routine detail supplies the exact target hash required for a real proposal edit', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'corpus-assistant-tools-'));
  const real = await createService({ dataDir });
  t.after(async () => { real.close(); await rm(dataDir, { recursive: true, force: true }); });
  await real.saveSettings({ apiKey: 'assistant-tools-private-key' });
  const target = real.getState().routines[0];
  const detail = await callAssistantTool(real, 'corpus_get_routine', { id: target.id, limit: 10, setLimit: 10 });
  assert.equal(detail.baseHash, entityHash(target));
  const proposal = await callAssistantTool(real, 'corpus_submit_proposal', {
    requestId: '44444444-4444-4444-8444-444444444444', title: 'A bounded edit', rationale: 'Keep the same routine after reviewing its bounded detail.', programs: [],
    routines: [{ key: 'edit', targetId: detail.id, baseHash: detail.baseHash, routine: {
      title: detail.title,
      exercises: detail.exercises.map((exercise) => ({ exercise_template_id: exercise.exercise_template_id, notes: exercise.notes, rest_seconds: exercise.rest_seconds, sets: exercise.sets })),
    } }],
  });
  assert.equal(proposal.status, 'draft');
  assert.equal(JSON.stringify(await callAssistantTool(real, 'corpus_summary', {})).includes('assistant-tools-private-key'), false);
});

test('knowledge search passes bounded filters through and returns compact rows', async () => {
  const { calls, stub } = library();
  const result = await callAssistantTool(stub, 'corpus_search_knowledge', { query: 'creatine', topic: 'supplements', tag: 'creatine', kind: 'video', status: 'all', limit: 5, offset: 0 });
  assert.deepEqual(calls[0], { offset: 0, limit: 5, query: 'creatine', topic: 'supplements', tag: 'creatine', kind: 'video', status: 'all' });
  const [row] = result.items;
  assert.deepEqual(Object.keys(row), ['id', 'kind', 'title', 'creator', 'host', 'url', 'published_on', 'duration_minutes', 'topics', 'tags', 'rating', 'status', 'summary_by', 'summaryPreview', 'hasContent']);
  assert.ok(row.summaryPreview.length <= 301 && row.summaryPreview.endsWith('…'));
  assert.equal(row.hasContent, true);
  assert.equal(JSON.stringify(row).includes('N'.repeat(30)), false);
  assert.deepEqual(result.page, { offset: 0, limit: 5, total: 1, nextOffset: null });
  await assert.rejects(callAssistantTool(stub, 'corpus_search_knowledge', { nope: true }), AssistantToolError);
  await assert.rejects(callAssistantTool(stub, 'corpus_search_knowledge', { topic: 'astronomy' }), AssistantToolError);
  await assert.rejects(callAssistantTool(stub, 'corpus_search_knowledge', { limit: 50 }), AssistantToolError);
  await assert.rejects(callAssistantTool(service(), 'corpus_search_knowledge', {}), (error) => error instanceof AssistantToolError && error.status === 503);
});

test('a knowledge source pages summary, notes, and stored text, and reports a missing source', async () => {
  const { stub } = library();
  const summary = await callAssistantTool(stub, 'corpus_get_knowledge_source', { id: 's1', textLimit: 300 });
  assert.equal(summary.section, 'summary');
  assert.equal(summary.title, 'Creatine, reviewed');
  assert.equal(summary.text.length, 300);
  assert.deepEqual(summary.page, { offset: 0, limit: 300, total: 400, nextOffset: 300 });
  const notes = await callAssistantTool(stub, 'corpus_get_knowledge_source', { id: 's1', section: 'notes' });
  assert.equal(notes.text, 'N'.repeat(30));
  assert.equal(notes.page.nextOffset, null);
  const content = await callAssistantTool(stub, 'corpus_get_knowledge_source', { id: 's1', section: 'content', textLimit: 20 });
  assert.equal(content.text, 'C'.repeat(20));
  assert.deepEqual(content.page, { offset: 0, limit: 20, total: 50, nextOffset: 20 });
  const empty = await callAssistantTool(library({ getKnowledgeContent: () => ({ source_id: 's1', text: '', origin: null, char_count: 0, updated_at: 'b' }) }).stub, 'corpus_get_knowledge_source', { id: 's1', section: 'content' });
  assert.equal(empty.text, '');
  assert.equal(empty.page.total, 0);
  await assert.rejects(callAssistantTool(stub, 'corpus_get_knowledge_source', { id: 'missing' }), (error) => error instanceof AssistantToolError && error.code === 'not_found' && error.status === 404);
  await assert.rejects(callAssistantTool(stub, 'corpus_get_knowledge_source', { id: 's1', section: 'private' }), AssistantToolError);
});

test('the knowledge tools are read-only and the summary counts saved sources', async () => {
  for (const name of ['corpus_search_knowledge', 'corpus_get_knowledge_source']) {
    const tool = MCP_TOOLS.find((item) => item.name === name);
    assert.ok(tool.title);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.idempotentHint, true);
  }
  // The library has write tools, but nothing that deletes a source or touches the user's own fields.
  assert.deepEqual(ASSISTANT_TOOLS.filter((tool) => /knowledge/.test(tool.name) && /delete|remove|rate|notes|status/i.test(tool.name)), []);
  const counted = await callAssistantTool(library().stub, 'corpus_summary', {});
  assert.equal(counted.counts.knowledgeSources, 1);
  // The library is not part of getState(); a service without it still summarizes.
  assert.equal((await callAssistantTool(service(), 'corpus_summary', {})).counts.knowledgeSources, 0);
});

test('knowledge writes send only assistant-writable fields, merge tags, and guard a user-written summary', async () => {
  const writes = [];
  const stored = { ...librarySource, summary: 'The user wrote this.', summary_by: 'user', tags: ['creatine'], topics: ['supplements'] };
  const { stub } = library({
    getKnowledgeSource: () => stored,
    saveKnowledgeSource: (body, options) => { writes.push([body, options]); return { ...stored, ...body, summary_by: body.summary ? 'assistant' : stored.summary_by }; },
    saveKnowledgeContent: (id, body) => { writes.push(['content', id, body]); return { source_id: id, text: body.text, origin: body.origin, char_count: body.text.length, updated_at: 'now' }; },
  });
  // The user's own fields are refused before any read or write happens.
  for (const args of [{ id: 's1', notes: 'x' }, { id: 's1', rating: 5 }, { id: 's1', status: 'read' }, { id: 's1', summary_by: 'user' }]) {
    await assert.rejects(callAssistantTool(stub, 'corpus_annotate_knowledge_source', args), AssistantToolError, JSON.stringify(args));
  }
  await assert.rejects(callAssistantTool(stub, 'corpus_annotate_knowledge_source', { id: 's1' }), { code: 'validation' }, 'an empty patch');
  await assert.rejects(callAssistantTool(stub, 'corpus_annotate_knowledge_source', { id: 's1', topics: ['astrology'] }), { code: 'validation' }, 'an unknown topic');
  await assert.rejects(callAssistantTool(stub, 'corpus_annotate_knowledge_source', { id: 's1', summary: 'A rewrite' }), { code: 'conflict', status: 409 }, 'the user wrote the summary');
  assert.equal(writes.length, 0, 'nothing was written by a refused call');

  const tagged = await callAssistantTool(stub, 'corpus_annotate_knowledge_source', { id: 's1', tags: ['timing', 'creatine'], topics: ['nutrition'] });
  assert.deepEqual(writes[0], [{ id: 's1', tags: ['creatine', 'timing', 'creatine'], topics: ['supplements', 'nutrition'] }, { author: 'assistant' }], 'tags and topics are added to the stored ones, in stored-first order');
  assert.deepEqual(tagged.written, ['topics', 'tags']);
  assert.equal(Object.hasOwn(tagged, 'summary'), false, 'the result is the compact row');

  await callAssistantTool(stub, 'corpus_annotate_knowledge_source', { id: 's1', tags: ['fresh'], replaceTags: true, summary: 'A rewrite', overwriteSummary: true });
  assert.deepEqual(writes[1][0], { id: 's1', tags: ['fresh'], summary: 'A rewrite' });

  const added = await callAssistantTool(stub, 'corpus_add_knowledge_source', { title: 'New', url: 'https://example.com/new', kind: 'article', tags: ['x'] });
  assert.deepEqual(writes[2], [{ url: 'https://example.com/new', title: 'New', kind: 'article', tags: ['x'] }, { author: 'assistant' }]);
  assert.equal(added.created, true);
  await assert.rejects(callAssistantTool(stub, 'corpus_add_knowledge_source', { url: 'https://example.com/x' }), { code: 'validation' }, 'a title is required');

  const content = await callAssistantTool(stub, 'corpus_save_knowledge_content', { id: 's1', text: 'Transcript line.' });
  assert.deepEqual(writes[3], ['content', 's1', { text: 'Transcript line.', origin: 'assistant' }]);
  assert.equal(content.char_count, 16);
  await assert.rejects(callAssistantTool(stub, 'corpus_save_knowledge_content', { id: 's1', text: '   ' }), { code: 'validation' }, 'empty text is not a removal');
  await assert.rejects(callAssistantTool(stub, 'corpus_save_knowledge_content', { id: 's1', text: 'x'.repeat(120_001) }), { code: 'validation' }, 'over the bridge budget');
  await assert.rejects(callAssistantTool(library({ saveKnowledgeSource: undefined }).stub, 'corpus_add_knowledge_source', { title: 'x' }), { code: 'unavailable' });
});

test('knowledge writes against the real service label the summary as an assistant draft and keep the user in charge', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'corpus-assistant-knowledge-'));
  const real = await createService({ dataDir });
  t.after(async () => { real.close(); await rm(dataDir, { recursive: true, force: true }); });
  const added = await callAssistantTool(real, 'corpus_add_knowledge_source', { title: 'Creatine, revisited', url: 'https://www.youtube.com/watch?v=abc123xyz00', creator: 'Barbell Evidence', tags: ['Creatine'] });
  assert.equal(added.kind, 'video', 'the kind is detected from the link');
  assert.equal(added.status, 'unread');
  await assert.rejects(callAssistantTool(real, 'corpus_add_knowledge_source', { title: 'Again', url: 'https://youtu.be/abc123xyz00' }), { code: 'conflict', status: 409 }, 'the same video is one source');

  const annotated = await callAssistantTool(real, 'corpus_annotate_knowledge_source', { id: added.id, summary: 'The video argues 3–5 g daily is enough.', tags: ['dosing'], topics: ['supplements'] });
  assert.equal(annotated.summary_by, 'assistant');
  assert.deepEqual(annotated.tags, ['creatine', 'dosing']);
  assert.deepEqual(annotated.topics, ['supplements']);
  let stored = real.getKnowledgeSource(added.id);
  assert.equal(stored.summary, 'The video argues 3–5 g daily is enough.');
  assert.deepEqual([stored.notes, stored.rating, stored.status], ['', null, 'unread'], 'nothing of the user\'s changed');

  // An assistant draft may be revised; the user's rewrite may not, without the flag.
  await callAssistantTool(real, 'corpus_annotate_knowledge_source', { id: added.id, summary: 'Revised draft.' });
  await real.saveKnowledgeSource({ id: added.id, summary: 'My own words.' });
  await assert.rejects(callAssistantTool(real, 'corpus_annotate_knowledge_source', { id: added.id, summary: 'Overwritten.' }), { code: 'conflict' });
  assert.equal(real.getKnowledgeSource(added.id).summary, 'My own words.');
  await callAssistantTool(real, 'corpus_annotate_knowledge_source', { id: added.id, summary: 'Overwritten.', overwriteSummary: true });
  stored = real.getKnowledgeSource(added.id);
  assert.deepEqual([stored.summary, stored.summary_by], ['Overwritten.', 'assistant']);

  const content = await callAssistantTool(real, 'corpus_save_knowledge_content', { id: added.id, text: 'Full transcript.' });
  assert.equal(content.origin, 'assistant');
  assert.equal(real.getKnowledgeContent(added.id).text, 'Full transcript.');
  const detail = await callAssistantTool(real, 'corpus_get_knowledge_source', { id: added.id, section: 'content' });
  assert.equal(detail.text, 'Full transcript.');
  const workflow = await callAssistantTool(real, 'corpus_workflow', { name: 'corpus-annotate-knowledge' });
  assert.match(workflow.instructions, /corpus_annotate_knowledge_source/);
  const tools = MCP_TOOLS.filter((tool) => /knowledge/.test(tool.name));
  assert.deepEqual(tools.map((tool) => [tool.name, tool.annotations.readOnlyHint, tool.annotations.idempotentHint]), [
    ['corpus_search_knowledge', true, true], ['corpus_get_knowledge_source', true, true],
    ['corpus_add_knowledge_source', false, false], ['corpus_annotate_knowledge_source', false, true], ['corpus_save_knowledge_content', false, true],
  ]);
});
