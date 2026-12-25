import test from 'node:test';
import assert from 'node:assert/strict';

import { ANALYSIS_VERSION, analyzeProgram, buildPlan } from '../server/program-analysis.js';

const template = (id, primary_muscle_group, extra = {}) => ({
  id, title: id.toUpperCase(), type: 'weight_reps', equipment: 'barbell', primary_muscle_group, secondary_muscle_groups: [], ...extra,
});
const templates = [
  template('squat', 'quadriceps', { secondary_muscle_groups: ['glutes', 'hamstrings'] }),
  template('bench', 'chest', { secondary_muscle_groups: ['triceps'] }),
  template('dbbench', 'chest', { equipment: 'dumbbell' }),
  template('curl', 'biceps', { equipment: 'dumbbell' }),
  template('calf', 'calves'),
  template('pullup', 'lats', { type: 'reps_only', equipment: 'none' }),
  template('bike', 'cardio', { type: 'distance_duration' }),
  template('stretch', 'other', { type: 'duration' }),
];

const planned = (id, sets = 3, set = { rep_range: { start: 6, end: 8 } }) => ({
  exercise_template_id: id, title: `Plan ${id}`, sets: Array.from({ length: sets }, () => ({ type: 'normal', ...set })),
});
const routine = (id, ...exercises) => ({ id, title: `Routine ${id}`, exercises });
const programOf = (routineIds, extra = {}) => ({
  id: 'p1', title: 'Block', description: '', start_date: '2026-10-12', duration_weeks: 4,
  days: routineIds.map((routineId, index) => ({ label: `Day ${index + 1}`, routineId })), ...extra,
});

// Local noon-ish times: week 1 starts on Monday 12 October 2026, and the block
// crosses the end of summer time in Europe and North America.
const at = (offset, hour = 18, minute = 0) => new Date(2026, 9, 12 + offset, hour, minute);
const done = (id, sets = 3, weight_kg = 50, reps = 8) => ({
  exercise_template_id: id, title: id, sets: Array.from({ length: sets }, () => ({ type: 'normal', weight_kg, reps })),
});
let counter = 0;
const session = (offset, routine_id, ...exercises) => ({
  id: `w${counter += 1}`, title: 'Session', routine_id, start_time: at(offset).toISOString(), end_time: at(offset, 19).toISOString(), exercises,
});

function analyze({ program, routines, workouts = [], now, dailyMetrics = {}, exerciseTemplates = templates }) {
  const plan = buildPlan(program, routines, exerciseTemplates, now);
  return analyzeProgram({ program, plan, workouts, exerciseTemplates, dailyMetrics, now });
}
const codes = (items) => items.map(({ code }) => code);
const states = (week) => week.days.map(({ state, extra }) => state + (extra ? `+${extra}` : ''));
const exercise = (analysis, id) => analysis.exercises.find(({ templateId }) => templateId === id);
const muscle = (analysis, id) => analysis.muscles.find((entry) => entry.id === id);

function deepFreeze(value) {
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

const A = routine('a', planned('squat'), planned('bench'));
const B = routine('b', planned('curl'), planned('calf'));
const fullA = (offset, weight) => session(offset, 'a', done('squat', 3, weight), done('bench', 3, weight));
const fullB = (offset) => session(offset, 'b', done('curl'), done('calf'));

test('the plan keeps resistance work, reads every rep format and keys on days and dates', () => {
  const mixed = routine('a', planned('bike', 1), planned('squat', 3), planned('stretch', 1),
    { ...planned('squat', 1, { reps: 12 }), sets: [{ type: 'warmup', reps: 20 }, { type: 'normal', reps: 12 }] },
    planned('bench', 2, { rep_range: { start: 8, end: null } }), planned('curl', 1, {}), planned('gone', 2));
  const program = programOf(['a', 'missing']);
  const plan = buildPlan(program, [mixed], templates, at(0));
  assert.deepEqual([plan.cycleWeeks, plan.sessionsPerWeek, plan.capturedAt], [1, 2, at(0).toISOString()]);
  assert.deepEqual(plan.days[0].exercises.map(({ templateId, position, sets, repMin, repMax, muscle: target }) => [templateId, position, sets, repMin, repMax, target]), [
    ['squat', 0, 4, 6, 12, 'quadriceps'], ['bench', 1, 2, 8, null, 'chest'], ['curl', 2, 1, null, null, 'biceps'], ['gone', 3, 2, 6, 8, null],
  ]);
  assert.equal(plan.days[0].sets, 9);
  assert.deepEqual([plan.days[1].missing, plan.days[1].sets, plan.days[1].exercises], [true, 0, []]);

  assert.equal(buildPlan(program, [], templates, at(9)).key, plan.key);
  assert.notEqual(buildPlan({ ...program, duration_weeks: 5 }, [mixed], templates, at(0)).key, plan.key);
  assert.notEqual(buildPlan(programOf(['missing', 'a']), [mixed], templates, at(0)).key, plan.key);
});

test('attendance counts finished weeks and never the open one', () => {
  // Week 1: both, plus A again. Week 2: B on Sunday, after the clocks may have
  // changed. Week 3 is running, with a three-set A (under 70% of six sets).
  const workouts = [
    fullA(0), fullB(2), fullA(4), fullB(13), session(14, 'a', done('squat', 3)), session(15, 'other', done('curl')), fullA(20),
  ];
  const result = analyze({ program: programOf(['a', 'b']), routines: [A, B], workouts, now: at(16) });
  assert.equal(result.version, ANALYSIS_VERSION);
  assert.deepEqual([result.status, result.basis, result.asOf], ['active', 'scheduled', '2026-10-28']);
  assert.deepEqual(result.period, { startDate: '2026-10-12', endDate: '2026-11-08', durationWeeks: 4, currentWeek: 3, finishedWeeks: 2, elapsedDays: 17, totalDays: 28 });
  assert.deepEqual(result.weeks.map(states), [['done+1', 'done'], ['missed', 'done'], ['short', 'open'], ['upcoming', 'upcoming']]);
  assert.deepEqual(result.weeks.map(({ state, sessions, planned: due, sets, setsPlanned }) => [state, sessions, due, sets, setsPlanned]), [
    ['finished', 3, 2, 18, 12], ['finished', 1, 2, 6, 12], ['current', 1, 2, 3, 12], ['upcoming', 0, 2, 0, 12],
  ]);
  assert.deepEqual(result.weeks.map(({ startDate }) => startDate), ['2026-10-12', '2026-10-19', '2026-10-26', '2026-11-02']);
  assert.equal(result.weeks[0].days[0].workoutIds.length, 2);

  const { totals } = result;
  // Due: two finished weeks of two, plus the one done this week. Done: 4.
  assert.deepEqual([totals.sessions, totals.extraSessions, totals.sessionsDue, totals.sessionsPlanned, totals.attendancePct], [5, 1, 5, 8, 80]);
  assert.deepEqual([totals.sessionsPerWeek, totals.shortSessions, totals.otherSessions, totals.minutes, totals.medianMinutes], [1.5, 1, 1, 300, 60]); // the repeat of A is not a planned session
  assert.deepEqual([totals.sets, totals.setsPlannedInSessions, totals.setCompletionPct], [27, 30, 90]);
  assert.equal(totals.volumeKg, 27 * 400);
  assert.deepEqual(result.days.map(({ done: count, due }) => [count, due]), [[2, 3], [2, 2]]);
  assert.match(result.verdict.headline, /^So far you have done 4 of 5 sessions due\.$/);
  assert.ok(codes(result.findings).includes('too_early'));
  assert.equal(result.findings.find(({ code }) => code === 'week_open').title, '1 session left this week');
});

test('70% of the planned sets is not a short session', () => {
  const ten = routine('a', planned('squat', 5), planned('bench', 5));
  const run = (sets) => analyze({ program: programOf(['a']), routines: [ten], workouts: [session(0, 'a', done('squat', 5), done('dbbench', sets))], now: at(1) });
  assert.equal(run(2).weeks[0].days[0].state, 'done'); // the swapped-in sets count
  assert.equal(run(1).weeks[0].days[0].state, 'short');
});

test('eight to fourteen days make a two-week cycle', () => {
  const ids = Array.from({ length: 9 }, (_, index) => `r${index}`);
  const routines = ids.map((id) => routine(id, planned('squat')));
  const visit = (offset, index) => session(offset, ids[index], done('squat'));
  const workouts = [visit(0, 0), visit(1, 1), visit(2, 2), visit(3, 3), visit(7, 4), visit(8, 5), visit(9, 6)];
  const program = programOf(ids);
  const midway = analyze({ program, routines, workouts, now: at(10) });
  assert.deepEqual([midway.plan.cycleWeeks, midway.plan.sessionsPerWeek], [2, 4.5]);
  assert.deepEqual(midway.weeks.map(({ planned: due }) => due), [5, 4, 5, 4]);
  // Nothing is missed until the cycle is over.
  assert.deepEqual([midway.totals.sessionsDue, midway.totals.attendancePct], [7, 100]);
  assert.deepEqual(states(midway.weeks[0]), ['done', 'done', 'done', 'done', 'none', 'none', 'none', 'none', 'none']);
  assert.deepEqual(states(midway.weeks[1]), ['none', 'none', 'none', 'none', 'done', 'done', 'done', 'open', 'open']);

  const later = analyze({ program, routines, workouts, now: at(15) });
  assert.deepEqual([later.totals.sessionsDue, later.totals.attendancePct], [9, 78]);
  assert.deepEqual(states(later.weeks[1]).slice(-2), ['missed', 'missed']);
  assert.equal(muscle(later, 'quadriceps').planned, 13.5); // 27 sets over two weeks

  // Three weeks end in half a cycle, which asks for five of the nine days.
  const odd = analyze({ program: programOf(ids, { duration_weeks: 3 }), routines, workouts, now: at(30) });
  assert.deepEqual([odd.totals.sessionsPlanned, odd.totals.sessionsDue], [14, 14]);
});

test('an absent exercise is swapped once per matching stand-in, otherwise skipped', () => {
  const chest = routine('a', planned('bench'), planned('dbbench'), planned('curl'), planned('bike', 1));
  const extra = template('fly', 'chest');
  const workouts = [
    session(0, 'a', done('fly')), // one stand-in for two chest exercises
    session(7, 'a', done('bench'), done('bench', 1), done('dbbench'), done('curl')), // repeat entries merge
    session(14, 'a', done('bench'), { ...done('dbbench', 1), sets: [{ type: 'warmup', weight_kg: 5, reps: 8 }] }, done('curl')), // warm-ups only
  ];
  const result = analyze({ program: programOf(['a']), routines: [chest], workouts, now: at(20), exerciseTemplates: [...templates, extra] });
  assert.deepEqual(exercise(result, 'bench').adherence, { opportunities: 3, performed: 2, swapped: 1, skipped: 0 });
  assert.deepEqual(exercise(result, 'dbbench').adherence, { opportunities: 3, performed: 1, swapped: 0, skipped: 2 });
  assert.deepEqual(exercise(result, 'bench').series.map(({ sets }) => sets), [4, 3]);
  assert.deepEqual([exercise(result, 'fly').planned, exercise(result, 'fly').adherence], [false, null]);
  assert.equal(exercise(result, 'bike'), undefined);
});

test('muscles count half for secondary work and average over finished weeks, empty ones included', () => {
  const workouts = [fullA(0), fullA(14)]; // weeks 1 and 3; week 2 empty
  const result = analyze({ program: programOf(['a']), routines: [A], workouts, now: at(15) });
  assert.deepEqual(muscle(result, 'glutes'), { id: 'glutes', label: 'Glutes', planned: 1.5, actual: 0.8, plannedDirect: 0, actualDirect: 0, weekly: [1.5, 0, 1.5] });
  assert.deepEqual([muscle(result, 'quadriceps').actual, muscle(result, 'quadriceps').weekly], [1.5, [3, 0, 3]]);
  assert.equal(muscle(result, 'calves'), undefined);
  assert.deepEqual(result.gaps, [{ startDate: '2026-10-19', endDate: '2026-10-25', weeks: 1, otherSessions: 0 }]);
  const first = analyze({ program: programOf(['a']), routines: [A], workouts: [fullA(0)], now: at(1) });
  assert.deepEqual([muscle(first, 'chest').actual, first.totals.sessionsPerWeek, first.pace], [null, null, null]);
});

test('lifts are ordered, summarised and compared with earlier history', () => {
  const eight = programOf(['a', 'b'], { duration_weeks: 8 });
  const workouts = [session(-30, null, done('squat', 1, 60), done('bench', 1, 200))];
  for (let week = 0; week < 8; week += 1) {
    workouts.push(session(week * 7, 'a', done('squat', 3, 50 + week * 5), done('bench', 3, 80 - week * 5)));
    workouts.push(session(week * 7 + 2, 'b', done('curl', 3, 10), ...(week < 4 ? [done('calf', 3, 30)] : [])));
  }
  const now = at(55); // the last day of the block
  const running = analyze({ program: eight, routines: [A, B], workouts, now });
  assert.deepEqual([running.status, running.period.finishedWeeks], ['active', 7]);
  const finished = analyze({ program: eight, routines: [A, B], workouts, now: at(56) });
  assert.deepEqual([finished.status, finished.asOf, finished.period.currentWeek, finished.period.finishedWeeks], ['completed', '2026-12-06', null, 8]);

  assert.deepEqual(finished.exercises.map(({ templateId, verdict, changePct }) => [templateId, verdict, changePct]), [
    ['squat', 'progressed', 45.5], // 55 -> 80
    ['curl', 'held', 0],
    ['bench', 'regressed', -33.3], // 75 -> 50
    ['calf', 'too_few', null],
  ]);
  assert.deepEqual(finished.exercises.map(({ newBest }) => newBest), [true, null, false, null]);
  assert.deepEqual([finished.totals.liftsJudged, finished.totals.medianChangePct, finished.totals.newBests], [3, 0, 1]);
  assert.deepEqual([finished.totals.lifts.too_few, finished.totals.lifts.not_scored], [1, 0]);
  assert.deepEqual(exercise(finished, 'calf').adherence, { opportunities: 8, performed: 4, swapped: 0, skipped: 4 });
  // Curl first reached its best on 14 October: seven sessions and 53 days before the end.
  assert.deepEqual([exercise(finished, 'curl').stalled, exercise(finished, 'curl').daysSinceBest], [true, 53]);
  assert.equal(exercise(finished, 'squat').last.range, 'top');
  assert.equal(finished.verdict.headline, 'You did 16 of 16 planned sessions, and 1 of the 3 exercises that can be judged has improved.');
  assert.equal(finished.verdict.detail, 'Of the others, 1 held steady and 1 went down. 1 more was done too few times to judge. The typical change in exercises done with weights is 0%, counting weight and reps together.');
  assert.match(finished.findings[0].detail, /^SQUAT \+46%\./); // the payload's 45.5 as a whole number
  assert.doesNotMatch(JSON.stringify([finished.verdict, finished.findings]), /so far|yet|have been/i);

  // The result of a finished program no longer moves with the clock.
  const plan = buildPlan(eight, [A, B], templates, now);
  const read = (offset) => analyzeProgram({ program: eight, plan, workouts, exerciseTemplates: templates, dailyMetrics: {}, now: at(offset) });
  assert.deepEqual(read(56), read(200));

  // Calves were dropped after week 4, more than four weeks before the end.
  assert.deepEqual(codes(finished.findings), ['lifts_progressed', 'new_bests', 'attendance_strong', 'lifts_regressed', 'sessions_short', 'exercises_skipped', 'lifts_stalled']);
  assert.deepEqual(finished.next.carryOver.map(({ templateId }) => templateId), ['squat', 'curl', 'bench']);
  assert.deepEqual(finished.next.carryOver[0], { templateId: 'squat', title: 'SQUAT', loadKg: 85, reps: 8, sets: 3, repMin: 6, repMax: 8, range: 'top' });
  assert.deepEqual(codes(finished.next.considerations), ['dropped_exercises', 'stalled_lifts', 'ready_to_load']);
});

test('machine jumps are reported as information, not as progress', () => {
  const machines = [template('press', 'chest', { equipment: 'machine' })];
  const routines = [routine('a', planned('press'))];
  const workouts = [20, 40, 20, 40, 20, 40].map((weight, week) => session(week * 7, 'a', done('press', 3, weight)));
  const result = analyze({ program: programOf(['a'], { duration_weeks: 6 }), routines, workouts, now: at(50), exerciseTemplates: machines });
  assert.equal(result.exercises[0].verdict, 'not_comparable');
  assert.ok(!result.verdict.detail.includes('more were'));
  assert.ok(codes(result.findings).includes('loads_not_comparable'));
  assert.ok(codes(result.next.considerations).includes('machine_logging'));
});

// A finished ten-week program where day 1 is always done and day 2 `count` times.
function attendanceRun(count, { weeks = 10, first = weeks } = {}) {
  const workouts = [];
  for (let week = 0; week < first; week += 1) workouts.push(fullA(week * 7));
  for (let week = 0; week < count; week += 1) workouts.push(fullB(week * 7 + 2));
  return analyze({ program: programOf(['a', 'b'], { duration_weeks: weeks }), routines: [A, B], workouts, now: at(weeks * 7) });
}

test('attendance findings switch exactly at their lines', () => {
  assert.ok(codes(attendanceRun(8).findings).includes('attendance_strong')); // 18 of 20
  assert.ok(!codes(attendanceRun(7).findings).includes('attendance_strong'));
  assert.ok(!codes(attendanceRun(6).findings).includes('attendance_low')); // 16 of 20
  const low = attendanceRun(5); // 15 of 20
  assert.ok(codes(low.findings).includes('attendance_low'));
  // 1.5 of 2 rounds to 2, which is no reduction, so no number is suggested.
  assert.equal(low.next.considerations.find(({ code }) => code === 'frequency').title, 'Consider planning fewer sessions');
  assert.ok(!codes(attendanceRun(0, { weeks: 2, first: 2 }).findings).includes('attendance_low')); // only four due

  assert.ok(codes(attendanceRun(8).findings).includes('day_missed_most')); // 100% against 80%
  assert.ok(!codes(attendanceRun(9).findings).includes('day_missed_most'));
  assert.ok(!codes(attendanceRun(3, { weeks: 4 }).findings).includes('day_missed_most')); // 25 points, one session

  // Halves of five weeks: 2 a week against 1.6, then against 1.4.
  assert.ok(!codes(attendanceRun(8).findings).includes('pace_slipped'));
  const slipped = attendanceRun(7);
  assert.deepEqual(slipped.pace, { firstHalf: 2, secondHalf: 1.4 });
  assert.ok(codes(slipped.findings).includes('pace_slipped'));
});

test('the day missed most is judged on finished weeks, without ties', () => {
  const ids = ['a', 'b', 'c'];
  const C = routine('c', planned('pullup', 3));
  const run = (misses, now, extra = []) => analyze({
    program: programOf(ids, { duration_weeks: 8 }), routines: [A, B, C], now,
    workouts: [...ids.flatMap((id, index) => Array.from({ length: 5 - misses[index] }, (_, week) => session(week * 7 + index, id, done('squat', 6)))), ...extra],
  }).findings.find(({ code }) => code === 'day_missed_most');
  // Five finished weeks. The current week's sessions change nothing.
  assert.equal(run([0, 1, 1], at(36), [fullA(35)]), undefined);
  assert.equal(run([0, 1, 2], at(36)).detail, 'It was missed 2 of 5 times in finished weeks. Day 1 was never missed.');
  assert.equal(run([0, 2, 2], at(36)), undefined);
});

test('repeats do not count toward the kept frequency', () => {
  const frequency = (result) => result.next.considerations.find(({ code }) => code === 'frequency');
  // Day 1 twice every week and day 2 never: two sessions a week, one of two planned.
  const repeats = [0, 1, 2, 3].flatMap((week) => [fullA(week * 7), fullA(week * 7 + 3)]);
  const result = analyze({ program: programOf(['a', 'b']), routines: [A, B], workouts: repeats, now: at(28) });
  assert.deepEqual([result.totals.sessions, result.totals.sessionsPerWeek, result.pace], [8, 1, { firstHalf: 1, secondHalf: 1 }]);
  assert.deepEqual([frequency(result).title, frequency(result).detail], ['Consider planning 1 session a week', 'You averaged 1 of 2 planned sessions a week.']);
  // There is nothing below one session a week to suggest.
  const single = analyze({ program: programOf(['a'], { duration_weeks: 8 }), routines: [A], workouts: [fullA(0), fullA(7), fullA(14)], now: at(56) });
  assert.ok(codes(single.findings).includes('attendance_low'));
  assert.equal(frequency(single), undefined);
});

test('a gap names other training logged in it', () => {
  const run = (...others) => analyze({ program: programOf(['a']), routines: [A], now: at(28), workouts: [fullA(0), fullA(21), ...others] });
  const gap = (result) => result.findings.find(({ code }) => code === 'training_gap');
  assert.deepEqual([gap(run()).title, gap(run()).detail], ['2 weeks without a program session', 'The break started on 19 October 2026.']);
  const busy = run(session(8, 'x', done('curl')), session(15, null, done('curl')), session(22, 'x', done('curl')));
  assert.equal(busy.gaps[0].otherSessions, 2);
  assert.match(gap(busy).detail, /You logged 2 other sessions in those weeks\.$/);
});

test('a two-week cycle is not described as one week', () => {
  const ids = Array.from({ length: 9 }, (_, index) => `r${index}`);
  const open = (count, now) => analyze({
    program: programOf(ids), routines: ids.map((id) => routine(id, planned('squat'))), now,
    workouts: ids.slice(0, count).map((id, index) => session(index, id, done('squat'))),
  }).findings.find(({ code }) => code === 'week_open');
  assert.deepEqual([open(2, at(3)).title, open(2, at(3)).detail], ['7 sessions left in this 2-week cycle', 'The cycle runs through week 2. Nothing in it counts as missed until then.']);
  assert.deepEqual([open(9, at(9)).title, open(9, at(9)).detail], ['This 2-week cycle is done', 'All sessions planned for weeks 1 to 2 are done.']);
});

test('a program without scorable work says so', () => {
  const easy = analyze({ program: programOf(['a']), routines: [routine('a', planned('bike', 1), planned('stretch', 1))], workouts: [session(0, 'a', done('bike', 1))], now: at(1) });
  assert.match(easy.verdict.detail, /^This program has no strength exercises, so no progress is scored\./);
  assert.ok(!codes(easy.findings).includes('too_early'));
  assert.equal(easy.weeks[0].days[0].state, 'done');

  const workouts = Array.from({ length: 8 }, (_, week) => session(week * 7, 'a', done('calf', 3, 30, 25)));
  const high = analyze({ program: programOf(['a'], { duration_weeks: 8 }), routines: [routine('a', planned('calf'))], workouts, now: at(56) });
  assert.equal(high.exercises[0].verdict, 'not_scored');
  assert.match(high.verdict.detail, /^None of its exercises can be scored\..*sets above 20 reps/);
});

test('starting points hold a set that was performed', () => {
  const ramp = { exercise_template_id: 'squat', sets: [[100, 5], [80, 10], [70, 12]].map(([weight_kg, count]) => ({ type: 'normal', weight_kg, reps: count })) };
  const [entry] = analyze({ program: programOf(['a']), routines: [A], workouts: [session(0, 'a', ramp)], now: at(1) }).next.carryOver;
  assert.deepEqual([entry.loadKg, entry.reps, entry.sets, entry.range], [100, 5, 1, 'below']);
});

test('a deleted routine keeps the last plan Corpus saw for its day', () => {
  const program = programOf(['a', 'b']);
  const first = deepFreeze(buildPlan(program, [A, B], templates, at(0)));
  const second = buildPlan(program, [A], templates, at(7), first);
  const [, day] = second.days;
  assert.deepEqual([day.title, day.sets, day.missing, day.kept], ['Routine b', 6, false, true]);
  assert.deepEqual(day.exercises, first.days[1].exercises);
  assert.equal(second.days[0].kept, false);
  assert.equal(second.key, first.key);
  assert.deepEqual(buildPlan(program, [A], templates, at(14), second).days[1], day); // and stays kept
  const result = analyzeProgram({ program, plan: second, workouts: [fullB(2)], exerciseTemplates: templates, now: at(3) });
  assert.equal(result.weeks[0].days[1].state, 'done');
  assert.ok(result.assumptions.some((text) => text.startsWith('1 program day uses a routine that is no longer saved.')));
  // Nothing to keep: the day has no plan at all.
  assert.deepEqual([buildPlan(program, [A], templates, at(0)).days[1].missing, buildPlan(program, [A], templates, at(0)).days[1].kept], [true, false]);
});

test('skipping, session order and muscle findings switch exactly at their lines', () => {
  const four = routine('a', planned('squat', 5), planned('bench', 5), planned('curl', 5), planned('calf', 5));
  const run = (skips, weeks = 10) => analyze({
    program: programOf(['a'], { duration_weeks: weeks }), routines: [four], now: at(weeks * 7),
    workouts: Array.from({ length: weeks }, (_, week) => session(week * 7, 'a', done('squat', 5), done('bench', 5), done('curl', 5), ...(week < skips ? [] : [done('calf', 5)]))),
  });
  const at30 = run(3); // calf averages 3.5 of 5 sets: exactly 70%; late half skipped 3 of 20
  assert.ok(!codes(at30.findings).some((code) => ['muscle_under_plan', 'late_exercises_dropped', 'exercises_skipped'].includes(code)));
  assert.ok(codes(run(4).findings).includes('muscle_under_plan'));
  assert.ok(!codes(run(4).findings).includes('exercises_skipped'));
  assert.ok(codes(run(5).findings).includes('exercises_skipped')); // half of ten
  assert.ok(!codes(run(5).findings).includes('late_exercises_dropped')); // 5 of 20
  const late = run(6); // 6 of 20
  assert.match(late.findings.find(({ code }) => code === 'late_exercises_dropped').detail, /6 of 20 planned exercises were skipped \(30%\).*0 of 20 \(0%\)/);
  assert.ok(codes(late.next.considerations).includes('order'));
  assert.ok(!codes(run(3, 3).findings).includes('exercises_skipped')); // three opportunities
});

test('short sessions are reported from a quarter of them, with the fall when there is one', () => {
  const run = (sets) => analyze({
    program: programOf(['a'], { duration_weeks: 8 }), routines: [routine('a', planned('squat', 10))], now: at(56),
    workouts: sets.map((count, week) => session(week * 7, 'a', done('squat', count))),
  }).findings.find(({ code }) => code === 'sessions_short');
  assert.equal(run([10, 10, 10, 10, 10, 10, 10, 6]), undefined); // 1 of 8
  assert.equal(run([6, 6, 6]), undefined); // three sessions
  const fell = run([10, 10, 10, 10, 10, 10, 6, 6]); // 2 of 8; 40 of 40, then 32 of 40
  assert.equal(fell.title, '2 of 8 sessions were short');
  assert.match(fell.detail, /100% of the planned sets in the first half of your sessions and 80% in the second\.$/);
  assert.match(run([6, 10, 10, 10, 10, 10, 10, 6]).detail, /Overall you did 90% of the planned sets/);
});

test('a lift that went down is never cut off by the limit on watch findings', () => {
  const four = routine('a', planned('squat', 5), planned('bench', 5), planned('curl', 5), planned('calf', 5));
  // Ten weeks, seven sessions, all short and without the last two exercises.
  const workouts = [0, 1, 2, 3, 4, 5, 7].map((week) => session(week * 7, 'a', done('squat', 5, 100 - week * 5), done('bench', 5)));
  const { findings } = analyze({ program: programOf(['a'], { duration_weeks: 10 }), routines: [four], workouts, now: at(70) });
  assert.deepEqual(codes(findings.filter(({ tone }) => tone === 'watch')),
    ['lifts_regressed', 'attendance_low', 'sessions_short', 'late_exercises_dropped', 'exercises_skipped']);
});

test('renaming a day keeps the plan key, and a stored plan shows the new name', () => {
  const program = programOf(['a', 'b']);
  const stored = deepFreeze(buildPlan(program, [A, B], templates, at(0)));
  const renamed = { ...program, days: [{ label: 'Heavy', routineId: 'a' }, { label: '', routineId: 'b' }] };
  assert.equal(buildPlan(renamed, [A, B], templates, at(0)).key, stored.key);
  const result = analyzeProgram({ program: renamed, plan: stored, workouts: [], exerciseTemplates: templates, now: at(40) });
  assert.deepEqual(result.plan.days.map(({ label }) => label), ['Heavy', 'Day 2']);
  assert.deepEqual(result.days.map(({ label }) => label), ['Heavy', 'Day 2']);
  assert.equal(stored.days[0].label, 'Day 1');
});

test('recovery medians need enough readings and compare equal windows', () => {
  const daily = (from, to, value) => Array.from({ length: to - from + 1 }, (_, index) => {
    const date = new Date(2026, 9, 12 + from + index, 12);
    return { date: `2026-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`, value };
  });
  const dailyMetrics = {
    sleep_minutes: [...daily(-10, -1, 400), ...daily(0, 4, 420), ...daily(10, 19, 450)],
    resting_hr: [...daily(-9, -1, 60), ...daily(0, 3, 61)],
    weight_kg: [...daily(0, 0, 80), ...daily(5, 5, 82), ...daily(12, 12, 81), ...daily(18, 18, 79)],
  };
  // Twenty days in, so the windows are ten days: days 0-9 and 10-19.
  const { recovery } = analyze({ program: programOf(['a']), routines: [A], workouts: [fullA(0)], now: at(19), dailyMetrics });
  assert.equal(recovery.windowDays, 10);
  assert.deepEqual(recovery.metrics, [
    { key: 'sleep_minutes', label: 'Sleep', unit: 'min', before: 400, start: 420, end: 450, days: 15 },
    { key: 'resting_hr', label: 'Resting heart rate', unit: 'bpm', before: null, start: null, end: null, days: 4 },
  ]);
  assert.deepEqual(recovery.bodyWeight, { startKg: 81, endKg: 80, startDate: '2026-10-12', endDate: '2026-10-30', readings: 4 });
  const three = analyze({ program: programOf(['a']), routines: [A], now: at(12), dailyMetrics });
  assert.equal(three.recovery.bodyWeight, null);
});

test('upcoming and unscheduled programs have nothing due', () => {
  const upcoming = analyze({ program: programOf(['a', 'b']), routines: [A, B], workouts: [fullA(-7)], now: at(-1) });
  assert.deepEqual([upcoming.status, upcoming.period.currentWeek, upcoming.totals.sessionsDue, upcoming.totals.attendancePct], ['upcoming', null, 0, null]);
  assert.ok(upcoming.weeks.every((week) => states(week).every((state) => state === 'upcoming')));
  assert.equal(upcoming.verdict.headline, 'This program starts on 12 October 2026.');
  assert.deepEqual([upcoming.findings, upcoming.next.considerations], [[], []]);

  const free = programOf(['a', 'b'], { start_date: null, duration_weeks: null });
  const result = analyze({ program: free, routines: [A, B], workouts: [fullA(2), fullB(9), fullA(9)], now: at(16) });
  assert.deepEqual([result.status, result.basis], ['unscheduled', 'unscheduled']);
  assert.deepEqual(result.period, { startDate: '2026-10-14', endDate: null, durationWeeks: null, currentWeek: 3, finishedWeeks: 2, elapsedDays: 15, totalDays: null });
  assert.deepEqual([result.totals.sessionsDue, result.totals.sessionsPlanned, result.totals.attendancePct, result.totals.sessionsPerWeek], [null, null, null, 1.5]);
  assert.deepEqual(result.weeks.map(states), [['done', 'none'], ['done', 'done'], ['none', 'none']]);
  assert.equal(result.days[0].due, null);
  assert.equal(result.verdict.headline, 'So far you have done 3 sessions.');
  const unused = analyze({ program: free, routines: [A, B], now: at(16) });
  assert.deepEqual([unused.weeks, unused.period.startDate, unused.totals.sessions], [[], null, 0]);
});

test('empty programs and damaged data give a result instead of an error', () => {
  const empty = analyze({ program: programOf([]), routines: [], workouts: [fullA(0)], now: at(3) });
  assert.deepEqual([empty.totals.sessions, empty.totals.attendancePct, empty.exercises], [0, null, []]);

  const workouts = [
    null, { id: 'x' }, { id: 'bad', routine_id: 'a', start_time: 'not a date' },
    { id: 'bare', routine_id: 'a', start_time: at(0).toISOString() },
    session(1, 'gone', done('squat')),
    session(2, 'a', null, { exercise_template_id: 'squat', sets: null }, { exercise_template_id: 'unknown', title: 'Mystery', sets: [null, { weight_kg: null, reps: null }] }),
  ];
  const result = analyze({
    program: programOf(['a', 'gone']), routines: [A, null], workouts, now: at(8),
    exerciseTemplates: [null, ...templates], dailyMetrics: { sleep_minutes: [null, { date: 'nope', value: 1 }], weight_kg: null },
  });
  assert.equal(result.totals.sessions, 3);
  assert.deepEqual([result.plan.days[1].missing, result.weeks[0].days[1].state], [true, 'done']);
  assert.deepEqual([exercise(result, 'unknown').title, exercise(result, 'unknown').verdict, exercise(result, 'unknown').muscle], ['Mystery', 'not_scored', null]);
  assert.doesNotThrow(() => analyzeProgram({ program: null, plan: null, now: 'nonsense' }));
});

test('inputs are never mutated', () => {
  const input = deepFreeze({
    program: programOf(['a', 'b']), routines: [A, B], workouts: [fullB(2), fullA(0)], exerciseTemplates: templates,
    dailyMetrics: { sleep_minutes: [{ date: '2026-10-12', value: 400 }] }, now: at(9),
  });
  assert.doesNotThrow(() => analyze(input));
});
