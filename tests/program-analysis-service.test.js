import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { createService } from '../server/service.js';
import { createApp } from '../server/index.js';
import { AssistantToolError, callAssistantTool, entityHash } from '../server/assistant-tools.js';
import { MCP_TOOLS } from '../server/mcp.js';

// Synthetic training only. The clock is fixed so a block can be watched while it
// runs and after it has ended.
const START = '2026-03-02'; // a Monday
const DAY_MS = 86_400_000;
const at = (day, hour = 18) => { const [year, month, date] = START.split('-').map(Number); return new Date(year, month - 1, date + day, hour); };
const template = (id, title, muscle = 'chest') => ({ id, title, type: 'weight_reps', primary_muscle_group: muscle, secondary_muscle_groups: [], equipment: 'barbell' });
const sets = (count, weight_kg, reps) => Array.from({ length: count }, (_, index) => ({ index, type: 'normal', weight_kg, reps }));
const routine = (id, exercises, setCount = 3) => ({ id, title: `Routine ${id}`, folder_id: null, exercises: exercises.map((item, index) => ({ index, title: item.title, exercise_template_id: item.id, notes: null, rest_seconds: 90, sets: Array.from({ length: setCount }, (_, setIndex) => ({ index: setIndex, type: 'normal', rep_range: { start: 5, end: 8 } })) })) });
const session = (day, routineId, exercises, kg, reps = 8) => ({ id: `w-${routineId}-${day}`, title: 'Session', routine_id: routineId, start_time: at(day).toISOString(), end_time: at(day, 19).toISOString(), exercises: exercises.map((item, index) => ({ index, title: item.title, exercise_template_id: item.id, notes: null, sets: sets(3, kg, reps) })) });

const bench = template('bench', 'Bench Press');
const squat = template('squat', 'Back Squat', 'quadriceps');
// Eight weeks, two sessions a week, adding weight every week.
function block(weeks = 8) {
  return {
    exercise_templates: [bench, squat],
    routines: [routine('a', [bench]), routine('b', [squat])],
    workouts: Array.from({ length: weeks }, (_, week) => [session(week * 7, 'a', [bench], 50 + week * 2.5), session(week * 7 + 2, 'b', [squat], 80 + week * 2.5)]).flat(),
  };
}
const blockProgram = { title: 'Spring block', days: [{ label: 'A', routineId: 'a' }, { label: 'B', routineId: 'b' }], start_date: START, duration_weeks: 8 };

function hevy(data, write = async () => new Response('{}', { status: 500 })) {
  return async (url, options = {}) => {
    if (options.method === 'POST' || options.method === 'PUT') return write(url, options);
    const target = new URL(url); const resource = target.pathname.split('/').at(-1);
    const page = Number(target.searchParams.get('page')); const size = Number(target.searchParams.get('pageSize'));
    return new Response(JSON.stringify({ page, page_count: Math.max(1, Math.ceil(data[resource].length / size)), [resource]: data[resource].slice((page - 1) * size, page * size) }));
  };
}
const setClock = (t, date) => { t.mock.timers.reset(); t.mock.timers.enable({ apis: ['Date'], now: date }); };
async function live(t, { data = block(), now = at(30), write } = {}) {
  setClock(t, now);
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'corpus-analysis-'));
  const service = await createService({ dataDir, fetchImpl: hevy(data, write) });
  t.after(async () => { try { service.close(); } catch { /* closed by the test */ } await rm(dataDir, { recursive: true, force: true }); });
  await service.saveSettings({ apiKey: 'a-safe-test-key' });
  await service.sync();
  return { service, dataDir, data };
}
function withDb(dataDir, work) { const db = new DatabaseSync(path.join(dataDir, 'corpus.sqlite')); try { return work(db); } finally { db.close(); } }
const row = (dataDir, id) => withDb(dataDir, (db) => db.prepare('SELECT * FROM program_analyses WHERE program_id = ?').get(id));
const count = (dataDir) => withDb(dataDir, (db) => db.prepare('SELECT COUNT(*) AS n FROM program_analyses').get().n);

test('a version 9 database migrates in place and keeps its data', async (t) => {
  const { service, dataDir } = await live(t);
  const program = await service.saveProgram(blockProgram);
  service.close();
  withDb(dataDir, (db) => { db.exec('DROP TABLE program_analyses'); db.prepare("UPDATE meta SET value = '9' WHERE key = 'schema_version'").run(); });
  const upgraded = await createService({ dataDir });
  t.after(() => upgraded.close());
  assert.equal(withDb(dataDir, (db) => db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value), '10');
  assert.deepEqual(upgraded.getState().programs, [program]);
  assert.equal(upgraded.getState().workouts.length, 16);
  assert.equal(upgraded.getProgramAnalysis(program.id).analysis.title, 'Spring block');
  assert.equal(count(dataDir), 1);
});

test('an analysis is stored with its headline and rewritten only when its content changes', async (t) => {
  const { service, dataDir, data } = await live(t);
  const program = await service.saveProgram(blockProgram);
  const saved = row(dataDir, program.id);
  const { analysis, updatedAt } = service.getProgramAnalysis(program.id);
  assert.equal(saved.mode, 'live');
  assert.equal(saved.status, 'active');
  assert.equal(saved.sessions_done, analysis.totals.sessions);
  assert.equal(saved.sessions_due, analysis.totals.sessionsDue);
  assert.equal(saved.attendance_pct, 100);
  assert.equal(saved.lifts_judged, analysis.totals.liftsJudged);
  assert.deepEqual(JSON.parse(saved.analysis_json), JSON.parse(JSON.stringify(analysis)));
  assert.equal(updatedAt, saved.updated_at);

  setClock(t, at(30, 21));
  const later = service.getProgramAnalysis(program.id);
  assert.equal(later.updatedAt, updatedAt, 'a later read the same day changes nothing');
  assert.deepEqual(later.analysis, JSON.parse(JSON.stringify(analysis)));

  data.workouts = [...data.workouts, session(29, 'a', [bench], 70)];
  await service.sync();
  assert.notEqual(row(dataDir, program.id).updated_at, updatedAt, 'the sync refreshed the row without a read');
  assert.equal(row(dataDir, program.id).analysis_json.includes('w-a-29'), true);
});

test('a finished program is not rewritten on later days', async (t) => {
  const { service, dataDir } = await live(t, { now: at(60) });
  const program = await service.saveProgram(blockProgram);
  const before = row(dataDir, program.id);
  assert.equal(before.status, 'completed');
  assert.ok(before.lifts_progressed >= 1);
  setClock(t, at(200));
  assert.equal(service.getProgramAnalysis(program.id).updatedAt, before.updated_at);
  assert.deepEqual(row(dataDir, program.id), before);
});

test('the plan follows the routine while a program runs and is kept once it has ended', async (t) => {
  const { service, dataDir, data } = await live(t);
  const program = await service.saveProgram(blockProgram);
  const plannedSets = () => service.getProgramAnalysis(program.id).analysis.plan.days[0].sets;
  assert.equal(plannedSets(), 3);
  data.routines = [routine('a', [bench], 4), routine('b', [squat])];
  await service.sync();
  assert.equal(plannedSets(), 4, 'an active program uses the routine as it is now');

  setClock(t, at(60));
  data.routines = [routine('a', [bench], 1), routine('b', [squat])];
  await service.sync();
  assert.equal(service.getProgramAnalysis(program.id).analysis.status, 'completed');
  assert.equal(plannedSets(), 4, 'reusing the routine for the next block leaves the last one alone');
  await service.saveProgram({ ...blockProgram, id: program.id, title: 'Renamed' });
  assert.equal(plannedSets(), 4, 'a new title is not a new plan');
  assert.equal(service.getProgramAnalysis(program.id).analysis.title, 'Renamed');
  data.routines = [routine('b', [squat])];
  await service.sync();
  assert.equal(plannedSets(), 4, 'even when the routine is gone from Hevy');

  data.routines = [routine('a', [bench], 1), routine('b', [squat])];
  await service.sync();
  await service.saveProgram({ ...blockProgram, id: program.id, duration_weeks: 7 });
  assert.equal(service.getProgramAnalysis(program.id).analysis.status, 'completed');
  assert.equal(plannedSets(), 1, 'new dates build a new plan');
  await service.saveProgram({ ...blockProgram, id: program.id, duration_weeks: 7, days: [blockProgram.days[1]] });
  const changed = service.getProgramAnalysis(program.id).analysis.plan;
  assert.deepEqual(changed.days.map((day) => day.routineId), ['b'], 'new days build a new plan');
  assert.equal(JSON.parse(row(dataDir, program.id).plan_json).key, changed.key);
});

test('a routine deleted while the program runs keeps its planned day', async (t) => {
  const { service, dataDir, data } = await live(t);
  const program = await service.saveProgram(blockProgram);
  const plan = () => JSON.parse(row(dataDir, program.id).plan_json);
  const [planned] = plan().days;
  assert.equal(planned.sets, 3);
  data.routines = [routine('b', [squat], 4)];
  await service.sync();
  assert.equal(service.getProgramAnalysis(program.id).analysis.status, 'active');
  assert.deepEqual(plan().days[0].exercises, planned.exercises, 'the deleted routine leaves its plan behind');
  assert.equal(plan().days[1].sets, 4, 'the other day still follows its routine');
  await service.sync();
  setClock(t, at(60));
  await service.sync();
  const { analysis } = service.getProgramAnalysis(program.id);
  assert.equal(analysis.status, 'completed');
  assert.deepEqual(analysis.plan.days.map((day) => day.sets), [3, 4]);
  assert.deepEqual(analysis.plan.days[0].exercises, planned.exercises);
  assert.equal(analysis.exercises.find((exercise) => exercise.templateId === 'bench').planned, true);
});

test('an analysis is served, listed and exported while another process holds the database', async (t) => {
  const { service, dataDir } = await live(t);
  const program = await service.saveProgram(blockProgram);
  const stored = row(dataDir, program.id);
  setClock(t, at(60));
  const other = new DatabaseSync(path.join(dataDir, 'corpus.sqlite'));
  t.after(() => { try { other.close(); } catch { /* already closed */ } });
  other.exec('BEGIN IMMEDIATE');
  await assert.rejects(service.saveProgram(blockProgram), /locked/, 'the lock is real');
  assert.equal(service.getProgramAnalysis(program.id).analysis.status, 'completed');
  const { items: [item] } = await callAssistantTool(service, 'corpus_list_programs', {});
  assert.equal(item.analysis.status, 'completed', 'the headline is the fresh one, not the stored one');
  await service.exportMarkdown();
  assert.match(await readFile(path.join(dataDir, 'exports', 'programs.md'), 'utf8'), /### Analysis as of 2026-04-26/);
  other.exec('ROLLBACK');
  assert.deepEqual(row(dataDir, program.id), stored);
  service.getProgramAnalysis(program.id);
  assert.equal(row(dataDir, program.id).status, 'completed', 'the next read stores it');
});

test('analyses follow the mode, survive saving, and go with their program', async (t) => {
  const { service, dataDir } = await live(t);
  const program = await service.saveProgram(blockProgram);
  await service.setDemo(true);
  assert.throws(() => service.getProgramAnalysis(program.id), { code: 'not_found', status: 404 });
  assert.throws(() => service.getProgramAnalysis('missing'), { code: 'not_found', status: 404 });
  const demo = await service.saveProgram({ title: 'Demo plan', days: [{ label: 'A', routineId: service.getState().routines[0].id }] });
  assert.equal(service.getProgramAnalysis(demo.id).analysis.basis, 'unscheduled');
  assert.equal(row(dataDir, demo.id).mode, 'demo');
  assert.deepEqual([...service.getProgramAnalysisHeadlines().keys()], [demo.id]);
  await service.setDemo(false);
  // Block rewrites, so a row that is still there was kept rather than rebuilt.
  withDb(dataDir, (db) => db.exec("CREATE TRIGGER no_insert BEFORE INSERT ON program_analyses BEGIN SELECT RAISE(ABORT, 'blocked'); END"));
  await service.saveProgram({ ...blockProgram, id: program.id, description: 'Edited' });
  assert.ok(row(dataDir, program.id), 'saving a program does not cascade');
  withDb(dataDir, (db) => db.exec('DROP TRIGGER no_insert'));
  await service.deleteProgram(program.id);
  assert.equal(row(dataDir, program.id), undefined);
  assert.equal(count(dataDir), 1);
});

test('a failing analysis never fails the sync, the save, or the other programs', async (t) => {
  const { service, dataDir, data } = await live(t);
  const broken = await service.saveProgram(blockProgram);
  const other = await service.saveProgram({ ...blockProgram, title: 'Other' });
  const stale = row(dataDir, broken.id);
  withDb(dataDir, (db) => db.exec(`CREATE TRIGGER broken BEFORE INSERT ON program_analyses WHEN NEW.program_id = '${broken.id}' BEGIN SELECT RAISE(ABORT, 'analysis failed'); END`));
  data.workouts = [...data.workouts, session(29, 'a', [bench], 70)];
  const state = await service.sync();
  assert.equal(state.workouts.length, 17, 'the import is kept');
  assert.equal((await service.saveProgram({ ...blockProgram, id: broken.id, title: 'Still saved' })).title, 'Still saved');
  assert.deepEqual(row(dataDir, broken.id), stale);
  assert.ok(row(dataDir, other.id).analysis_json.includes('w-a-29'), 'one failure does not stop the rest');
  const listed = await callAssistantTool(service, 'corpus_list_programs', {});
  assert.equal(listed.items.find((item) => item.id === broken.id).analysis.status, 'active', 'the last headline is still served');
  await service.exportMarkdown();

  // The analysis itself throwing, on a stored date no save would accept.
  withDb(dataDir, (db) => { db.exec('DROP TRIGGER broken'); db.prepare("UPDATE programs SET start_date = 'garbage' WHERE id = ?").run(broken.id); });
  assert.throws(() => service.getProgramAnalysis(broken.id), RangeError);
  assert.equal((await service.sync()).workouts.length, 17);
  assert.deepEqual(row(dataDir, broken.id), stale);
});

test('accepting a draft and publishing its routine refresh the analyses, with remapped days', async (t) => {
  const { service, dataDir } = await live(t, { write: async (_url, options) => new Response(JSON.stringify({ routine: { ...JSON.parse(options.body).routine, id: 'remote-new' } }), { status: 201 }) });
  const proposal = await service.submitProposal({ requestId: '31a3fa09-5bc1-4c09-86bb-3530f8dbaf51', title: 'Next', rationale: 'A new block.', routines: [{ key: 'new', routine: { title: 'New', exercises: [{ exercise_template_id: 'bench', sets: [{ type: 'normal', reps: 5 }] }] } }], programs: [{ key: 'p', program: { title: 'Next block', start_date: null, duration_weeks: null, days: [{ label: 'Mon', routineKey: 'new' }] } }] });
  const { result } = await service.reviewProposal(proposal.id, { action: 'accept', expectedRevision: 1 });
  const plan = () => JSON.parse(row(dataDir, result.programIds.p).plan_json);
  assert.equal(plan().days[0].routineId, result.routineIds.new);
  await service.publishLocalRoutine(result.routineIds.new);
  assert.equal(plan().days[0].routineId, 'remote-new');
  assert.equal(plan().days[0].missing, false);
});

test('recovery reads the stored daily metrics from before a program that ended long ago', async (t) => {
  const { service, dataDir } = await live(t, { now: at(1200) });
  withDb(dataDir, (db) => {
    db.prepare("INSERT INTO metric_sources(id, kind, label, created_at, updated_at) VALUES ('google-health', 'api', 'Google Health', 'x', 'x')").run();
    const insert = db.prepare("INSERT INTO metric_points(source, metric, source_id, date, value, imported_at) VALUES ('google-health', ?, ?, ?, ?, 'x')");
    for (let day = -40; day < 60; day += 1) {
      const date = new Date(Date.parse(`${START}T00:00:00Z`) + day * DAY_MS).toISOString().slice(0, 10);
      insert.run('resting_hr', `r${day}`, date, day < -28 ? 90 : day < 0 ? 60 : 55);
      insert.run('sleep_minutes', `s${day}`, date, 200); insert.run('sleep_minutes', `t${day}`, date, 220);
      insert.run('steps', `p${day}`, date, 5000);
    }
  });
  const program = await service.saveProgram(blockProgram);
  const { metrics } = service.getProgramAnalysis(program.id).analysis.recovery;
  const heart = metrics.find((metric) => metric.key === 'resting_hr');
  assert.deepEqual([heart.before, heart.start, heart.end], [60, 55, 55]);
  assert.equal(metrics.find((metric) => metric.key === 'sleep_minutes').end, 420, 'points on one date are added up like the Metrics module does');
  assert.equal(metrics.some((metric) => metric.key === 'steps'), false);

  const call = (section) => callAssistantTool(service, 'corpus_program_analysis', { programId: program.id, section });
  assert.equal((await call('recovery')).recovery.metrics.find((metric) => metric.key === 'sleep_minutes').end, 420);
  for (const section of ['overview', 'weeks', 'exercises', 'muscles', 'next']) {
    const { note, ...answer } = await call(section);
    assert.doesNotMatch(JSON.stringify(answer), /recovery|sleep|resting|hrv|bodyWeight/i, `${section} carries no health data`);
  }
  assert.doesNotMatch(JSON.stringify(await callAssistantTool(service, 'corpus_list_programs', {})), /sleep|resting|hrv|bodyWeight/i);
  assert.match(MCP_TOOLS.find((tool) => tool.name === 'corpus_program_analysis').description, /only when the user asks/);
});

test('a Google Health sync refreshes the analyses', async (t) => {
  setClock(t, at(30));
  const day = (offset) => { const date = at(offset); return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() }; };
  const weights = Array.from({ length: 6 }, (_, index) => ({ name: `users/me/dataTypes/weight/dataPoints/w${index}`, weight: { weightGrams: String(80_000 + index * 100), sampleTime: { physicalTime: at(index * 5, 7).toISOString(), utcOffset: '0s', civilTime: { ...day(index * 5), hours: 7 } } } }));
  const source = hevy(block());
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'corpus-analysis-google-'));
  const service = await createService({ dataDir, fetchImpl: async (url, options) => {
    const { hostname, pathname } = new URL(String(url));
    if (hostname === 'oauth2.googleapis.com') return new Response(JSON.stringify({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600, scope: 'x', token_type: 'Bearer' }));
    if (hostname === 'health.googleapis.com') return new Response(JSON.stringify(pathname.endsWith(':dailyRollUp') ? { rollupDataPoints: [] } : { dataPoints: pathname.includes('/dataTypes/weight/') ? weights : [] }));
    return source(url, options);
  } });
  t.after(async () => { service.close(); await rm(dataDir, { recursive: true, force: true }); });
  await service.saveSettings({ apiKey: 'a-safe-test-key', googleClientId: 'client-id', googleClientSecret: 'client-secret' });
  await service.sync();
  const program = await service.saveProgram(blockProgram);
  assert.equal(JSON.parse(row(dataDir, program.id).analysis_json).recovery?.bodyWeight ?? null, null);
  const { url } = await service.googleHealthConnect({ redirectUri: 'http://127.0.0.1:3210/api/metrics/google/callback' });
  await service.googleHealthCallback({ code: 'code', state: new URL(url).searchParams.get('state') });
  await service.syncMetrics();
  assert.equal(JSON.parse(row(dataDir, program.id).analysis_json).recovery.bodyWeight.readings, 6);
});

test('GET /api/programs/:id/analysis answers with the analysis or a 404', async (t) => {
  const { service } = await live(t);
  const program = await service.saveProgram(blockProgram);
  const server = createApp(service).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const found = await fetch(`${base}/api/programs/${encodeURIComponent(program.id)}/analysis`);
  assert.equal(found.status, 200);
  const payload = await found.json();
  assert.deepEqual(Object.keys(payload), ['analysis', 'updatedAt']);
  assert.equal(payload.analysis.programId, program.id);
  const missing = await fetch(`${base}/api/programs/nope/analysis`);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'not_found');
  assert.equal((await fetch(`${base}/api/programs/${program.id}/analysis`, { headers: { Origin: 'https://attacker.example' } })).status, 403);
});

test('the assistant reads one section at a time with units, validation and a read-only hint', async (t) => {
  const { service } = await live(t, { now: at(60) });
  const program = await service.saveProgram(blockProgram);
  const call = (args) => callAssistantTool(service, 'corpus_program_analysis', { programId: program.id, ...args });
  const overview = await call({});
  assert.equal(overview.section, 'overview');
  assert.equal(overview.totals.attendancePct, 100);
  assert.match(overview.units, /kg/);
  assert.ok(overview.assumptions.length);
  for (const key of ['verdict', 'findings', 'period', 'pace', 'gaps', 'updatedAt']) assert.ok(Object.hasOwn(overview, key), key);
  const weeks = await call({ section: 'weeks', offset: 6, limit: 5 });
  assert.deepEqual(weeks.weeks.map((week) => week.week), [7, 8]);
  assert.deepEqual(weeks.weeks[0].days, ['done', 'done']);
  assert.equal(weeks.page.nextOffset, null);
  const exercises = await call({ section: 'exercises', limit: 1 });
  assert.equal(exercises.page.nextOffset, 1);
  const [lift] = exercises.exercises;
  assert.equal(lift.verdict, 'progressed');
  assert.ok(lift.changePct >= lift.marginPct);
  assert.equal(lift.exposures, 8);
  assert.deepEqual(lift.adherence, { opportunities: 8, performed: 8, swapped: 0, skipped: 0 });
  assert.ok(lift.start.loadKg < lift.end.loadKg && lift.last.reps.length === 3);
  assert.equal(Object.hasOwn(lift, 'series'), false);
  const muscles = await call({ section: 'muscles' });
  assert.ok(muscles.muscles.some((muscle) => muscle.id === 'chest'));
  const next = await call({ section: 'next' });
  assert.equal(next.carryOver.find((entry) => entry.templateId === 'bench').loadKg, 67.5);

  for (const args of [{ section: 'series' }, { section: 'weeks', limit: 21 }, { section: 'weeks', offset: -1 }, { limit: 5 }, { section: 'recovery', limit: 5 }, { nope: true }, { programId: '' }]) {
    await assert.rejects(async () => call(args), (error) => error instanceof AssistantToolError && error.code === 'validation', JSON.stringify(args));
  }
  await assert.rejects(callAssistantTool(service, 'corpus_program_analysis', {}), { code: 'validation' });
  await assert.rejects(call({ programId: 'missing' }), (error) => error instanceof AssistantToolError && error.status === 404);
  await assert.rejects(callAssistantTool({ getState: () => ({}) }, 'corpus_program_analysis', { programId: 'x' }), { code: 'unavailable' });
  const tool = MCP_TOOLS.find((item) => item.name === 'corpus_program_analysis');
  assert.equal(tool.title, 'Analyze a program');
  assert.equal(tool.annotations.readOnlyHint, true);
});

test('program lists carry a headline without changing the review hash', async (t) => {
  const { service } = await live(t, { now: at(60) });
  await service.saveProgram(blockProgram);
  const [program] = service.getState().programs;
  const { items: [item] } = await callAssistantTool(service, 'corpus_list_programs', {});
  const { analysis, ...rest } = item;
  assert.deepEqual(analysis, { status: 'completed', attendancePct: 100, liftsJudged: 2, liftsProgressed: 2 });
  assert.deepEqual(rest, { id: program.id, title: program.title, dayCount: 2, start_date: START, duration_weeks: 8, baseHash: entityHash(program) });
  const stub = await callAssistantTool({ getState: () => ({ programs: [program] }) }, 'corpus_list_programs', {});
  assert.equal(stub.items[0].analysis, null);
});

test('every section of a year-long, 14-day, 40-exercise program pages inside the budget', async (t) => {
  const name = '🏋️ Særlig lang øvelse med æøå og ekstra tekst '.repeat(4);
  const muscles = ['chest', 'quadriceps', 'lats', 'shoulders', 'hamstrings', 'biceps', 'triceps', 'glutes'];
  const templates = Array.from({ length: 40 }, (_, index) => template(`exercise-template-${index}`, `${index} ${name}`, muscles[index % muscles.length]));
  const dayExercises = (day) => Array.from({ length: 6 }, (_, index) => templates[(day * 6 + index) % 40]);
  const data = {
    exercise_templates: templates,
    routines: Array.from({ length: 14 }, (_, day) => ({ ...routine(`day-${day}`, dayExercises(day)), title: name })),
    // Every fifth fortnight is empty, so there are many gaps as well.
    workouts: Array.from({ length: 26 }, (_, cycle) => (cycle % 5 === 4 ? [] : Array.from({ length: 14 }, (_, day) => session(cycle * 14 + day, `day-${day}`, dayExercises(day), 40 + cycle)))).flat(),
  };
  const { service } = await live(t, { data, now: at(400) });
  const program = await service.saveProgram({ title: name.slice(0, 160), start_date: START, duration_weeks: 52, days: Array.from({ length: 14 }, (_, day) => ({ label: `${day} ${name}`.slice(0, 100), routineId: `day-${day}` })) });
  const size = (value) => Buffer.byteLength(JSON.stringify(value));
  const overview = await callAssistantTool(service, 'corpus_program_analysis', { programId: program.id });
  assert.equal(overview.truncated, undefined);
  assert.ok(size(overview) <= 12 * 1024);
  const expected = { weeks: 52, exercises: 40, muscles: muscles.length, next: 40 };
  for (const [section, total] of Object.entries(expected)) {
    const key = section === 'next' ? 'carryOver' : section;
    const seen = [];
    for (let offset = 0; offset !== null;) {
      const part = await callAssistantTool(service, 'corpus_program_analysis', { programId: program.id, section, offset, limit: 20 });
      assert.equal(part.truncated, undefined, `${section} at ${offset}`);
      assert.ok(size(part) <= 12 * 1024, `${section} at ${offset}: ${size(part)}`);
      seen.push(...part[key].map((entry) => entry.week ?? entry.templateId ?? entry.id));
      offset = part.page.nextOffset;
    }
    assert.equal(new Set(seen).size, total, `${section} pages reach every row`);
    assert.equal(seen.length, total, `${section} pages repeat nothing`);
  }
});

test('programs.md carries a short analysis in the saved unit', async (t) => {
  const { service, dataDir } = await live(t, { now: at(60) });
  await service.saveProgram(blockProgram);
  await service.saveSettings({ unit: 'lb' });
  await service.exportMarkdown();
  const markdown = await readFile(path.join(dataDir, 'exports', 'programs.md'), 'utf8');
  assert.match(markdown, /### Analysis as of 2026-04-26/);
  assert.match(markdown, /- Sessions: 16 of 16 due \(100%\)/);
  assert.match(markdown, /Bench Press: progressed, \+[\d.]+% \([\d.,]+ lb × 8 to [\d.,]+ lb × 8\)/);
  assert.doesNotMatch(markdown, /\d kg/);
});
