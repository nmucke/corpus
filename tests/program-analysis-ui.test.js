import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  adherenceText,
  attendanceGrid,
  changeGeometry,
  changeScale,
  exerciseTag,
  lastSetsText,
  marginText,
  muscleRows,
  plannedDone,
  rangeText,
  orderPrograms,
  programHash,
  repRangeText,
  requestedProgramId,
  resolveProgramId,
  restSummary,
  resultStats,
  scalePosition,
  seriesRuns,
  setText,
  signedPercent,
  splitExercises,
  startBand,
  startingSets,
  verdictCopy,
  verdictReason,
} from '../public/program-analysis-model.js';
import { formatDuration } from '../public/format.js';

const NOW = new Date(2026, 11, 25, 12);
const PROGRAMS = [
  { id: 'later', title: 'Later', start_date: '2027-03-01', duration_weeks: 4 },
  { id: 'soon', title: 'Soon', start_date: '2027-01-04', duration_weeks: 4 },
  { id: 'undated', title: 'Undated', start_date: null, duration_weeks: null },
  { id: 'old', title: 'Old', start_date: '2026-01-05', duration_weeks: 8 },
  { id: 'recent', title: 'Recent', start_date: '2026-09-07', duration_weeks: 8 },
  { id: 'running', title: 'Running', start_date: '2026-12-14', duration_weeks: 8 },
];

const lift = (fields = {}) => ({
  title: 'Lift', kind: 'load', verdict: 'progressed', exposures: 8, changePct: 20, marginPct: 5,
  adherence: { opportunities: 10, performed: 8, swapped: 1, skipped: 1 }, series: [], ...fields,
});

test('the running program is the default, then the one that ended last', () => {
  assert.deepEqual(orderPrograms(PROGRAMS, NOW).map((program) => program.id), ['running', 'recent', 'old', 'undated', 'soon', 'later']);
  assert.equal(resolveProgramId(PROGRAMS, '', NOW), 'running');
  const finished = PROGRAMS.filter((program) => program.id !== 'running');
  assert.equal(resolveProgramId(finished, '', NOW), 'recent');
  assert.equal(resolveProgramId([], 'old', NOW), '');
});

test('the address picks the program, and an unknown or malformed id falls back', () => {
  assert.equal(requestedProgramId('#program-analysis/a%20b'), 'a b');
  assert.equal(requestedProgramId('#program-analysis'), '');
  assert.equal(requestedProgramId('#programs/old'), '');
  assert.equal(requestedProgramId('#program-analysis/%E0%A4%A'), '');
  assert.equal(requestedProgramId(programHash('a/b c')), 'a/b c');
  assert.equal(resolveProgramId(PROGRAMS, 'old', NOW), 'old');
  assert.equal(resolveProgramId(PROGRAMS, 'deleted', NOW), 'running');
});

test('verdict words fit what the exercise measures', () => {
  assert.deepEqual(verdictCopy(lift()), { label: 'Stronger', tone: 'positive' });
  assert.equal(verdictCopy(lift({ kind: 'reps' })).label, 'More reps');
  assert.equal(verdictCopy(lift({ kind: 'time', verdict: 'regressed' })).label, 'Shorter sets');
  assert.deepEqual(verdictCopy(lift({ verdict: 'regressed' })), { label: 'Weaker', tone: 'warn' });
  assert.deepEqual(verdictCopy(lift({ kind: 'reps', verdict: 'held' })), { label: 'No clear change', tone: 'neutral' });
  assert.equal(verdictCopy(lift({ verdict: 'noisy' })).label, 'Too variable to tell');
  assert.equal(verdictCopy(lift({ verdict: 'too_few', exposures: 0 })).label, 'Not done');
  assert.equal(verdictCopy(lift({ exposures: 0, adherence: { opportunities: 0, performed: 0, swapped: 0, skipped: 0 } })).label, 'Not due yet');
});

test('a verdict is explained with its change and its margin', () => {
  assert.match(verdictReason(lift()), /^\+20% .* more than its normal variation of ±5%\.$/);
  assert.match(verdictReason(lift({ verdict: 'held', changePct: -2.5 })), /^−2\.5% .* not a clear change/);
  assert.match(verdictReason(lift({ comparable: 'partial' })), /very different loads are left out\.$/);
  assert.match(verdictReason(lift({ verdict: 'not_scored', changePct: null, marginPct: null })), /sets above 20 reps and drop sets are left out/);
  assert.match(verdictReason(lift({ kind: 'other', verdict: 'not_scored', changePct: null, marginPct: null })), /^This type of exercise/);
  assert.match(verdictReason(lift({ verdict: 'too_few', exposures: 1, changePct: null, marginPct: null })), /^1 session logged/);
});

test('percentages are whole and signed in a row, and exact in a sentence', () => {
  assert.equal(signedPercent(23.4), '+23%');
  assert.equal(signedPercent(4.8), '+5%');
  assert.equal(signedPercent(4.8, 1), '+4.8%');
  // Rounds as the server's sentences do, so one change never reads two ways.
  assert.equal(signedPercent(-20.5), '−20%');
  assert.equal(marginText(8.5), '±9%');
  assert.equal(marginText(8.5, 1), '±8.5%');
  assert.equal(marginText(null), '—');
  assert.equal(signedPercent(0), '0%');
  assert.equal(signedPercent(-0.04), '0%');
  assert.equal(signedPercent(null), '—');
});

test('sets read in the display unit and in the terms they were logged in', () => {
  assert.equal(setText({ loadKg: 50, reps: 8 }), '50 kg × 8');
  assert.equal(setText({ loadKg: 50, reps: 8 }, 'lb'), '110.2 lb × 8');
  assert.equal(setText({ loadKg: null, reps: 12 }), '12 reps');
  assert.equal(setText({ loadKg: null, reps: 1 }), '1 rep');
  assert.equal(setText({ loadKg: null, reps: null, seconds: 45 }), '45 s');
  assert.equal(setText(null), '—');
  assert.equal(lastSetsText({ loadKg: 65, reps: [8, 8, 7] }), '65 kg × 8, 8, 7');
  assert.equal(lastSetsText({ loadKg: null, reps: [15, 12] }), '15, 12 reps');
  assert.equal(lastSetsText({ loadKg: null, reps: [], seconds: 60 }), '60 s');
  assert.equal(repRangeText(6, 8), '6–8');
  assert.equal(repRangeText(10, 10), '10');
  assert.equal(repRangeText(null, null), '—');
});

test('adherence counts what was done, swapped and skipped', () => {
  assert.equal(adherenceText(lift()), '8 of 10 done · 1 swapped · 1 skipped');
  assert.equal(adherenceText(lift({ adherence: { opportunities: 7, performed: 7, swapped: 0, skipped: 0 } })), '7 of 7 done');
  assert.equal(adherenceText(lift({ adherence: null, exposures: 2 })), '2 sessions · not in the plan');
});

test('a lift carries at most one tag, and it never contradicts itself', () => {
  assert.equal(exerciseTag(lift({ newBest: true, stalled: false })), 'New best');
  assert.equal(exerciseTag(lift({ newBest: true, stalled: true, sessionsSinceBest: 7 })), 'New best 7 sessions ago');
  assert.equal(exerciseTag(lift({ newBest: false, stalled: true, sessionsSinceBest: 7 })), 'No new best in 7 sessions');
  assert.equal(exerciseTag(lift({ newBest: false, stalled: true, verdict: 'regressed' })), '');
  assert.equal(exerciseTag(lift({ newBest: null })), '');
});

test('a starting point fits one cell under a header that names the unit', () => {
  assert.equal(startingSets({ loadKg: 65, reps: 8, sets: 3 }), '65 × 8, 3 sets');
  assert.equal(startingSets({ loadKg: 65, reps: 8, sets: 1 }, 'lb'), '143.3 × 8, 1 set');
  assert.equal(startingSets({ loadKg: null, reps: 12, sets: 3 }), '12 reps, 3 sets');
  assert.equal(startingSets({ loadKg: 100, reps: 5, sets: 1 }), '100 × 5, 1 set');
  assert.equal(rangeText({ range: 'top', repMin: 8, repMax: 10 }), 'Met top of 8–10');
  assert.equal(rangeText({ range: null, repMin: 8, repMax: 10 }), '8–10');
  assert.equal(rangeText({ range: null, repMin: null, repMax: null }), '—');
});

test('judged lifts keep the payload order and the rest are summed up', () => {
  const { judged, rest } = splitExercises([
    lift({ title: 'a' }), lift({ title: 'b', verdict: 'noisy' }), lift({ verdict: 'too_few', exposures: 2 }),
    lift({ verdict: 'too_few', exposures: 3 }), lift({ verdict: 'not_comparable' }),
  ]);
  assert.deepEqual(judged.map((exercise) => exercise.title), ['a', 'b']);
  assert.equal(restSummary(rest), '2 too few sessions · 1 not comparable');
});

test('one change scale covers every change and margin, and outliers pin to its end', () => {
  const scale = changeScale([lift({ changePct: 23, marginPct: 4 }), lift({ changePct: -4, marginPct: 12 })]);
  assert.deepEqual(scale, { min: -20, max: 40, ticks: [-20, 0, 20, 40] });
  assert.equal(scalePosition(10, scale), 50);
  assert.deepEqual(changeScale([lift({ changePct: 90 }), lift({ changePct: -45 })]).ticks, [-60, -30, 0, 30, 60]);
  const wide = changeScale([lift({ changePct: 140 })]);
  assert.equal(wide.max, 60);
  const pinned = changeGeometry(lift({ changePct: 140 }), wide);
  assert.equal(pinned.at, 100);
  assert.equal(pinned.overflow, 'high');
  const loss = changeGeometry(lift({ changePct: -10, marginPct: 5 }), { min: -20, max: 30 });
  assert.deepEqual([loss.stemFrom, loss.stemTo, loss.bandFrom, loss.bandTo, loss.overflow], [20, 40, 30, 50, null]);
  // Nothing judged still gives a usable scale around zero.
  assert.deepEqual(changeScale([]).ticks, [-10, 0, 10]);
});

test('runs stay apart, and the band sits around the first three scored sessions', () => {
  const point = (performance, run, scored = true) => ({ performance, run, scored, date: '2026-10-01' });
  const series = [point(20, 0, false), ...[60, 64, 62, 66, 68, 70].map((value) => point(value, 1)), point(null, 1)];
  assert.deepEqual(seriesRuns(series).map((run) => run.length), [1, 6]);
  assert.deepEqual(startBand(lift({ series, marginPct: 10 })), { level: 62, from: 55.8, to: 68.2 });
  assert.equal(startBand(lift({ series, verdict: 'not_comparable' })), null);
  assert.equal(startBand(lift({ series: series.slice(0, 4) })), null);
});

const week = (number, state, days, sets = 0) => ({ week: number, startDate: '2026-12-14', endDate: '2026-12-20', state, sets, setsPlanned: 20, days });
const GRID = {
  basis: 'scheduled',
  plan: { days: [{ index: 0, missing: false }, { index: 1, missing: true }] },
  days: [{ dayIndex: 0, label: 'Monday', title: 'Lower', done: 1, due: 2 }, { dayIndex: 1, label: '', title: 'Upper', done: 0, due: 0 }],
  weeks: [
    week(1, 'finished', [{ dayIndex: 0, state: 'short', extra: 1, workoutIds: ['w1', 'w2'], date: '2026-12-14', sets: 6, setsPlanned: 10 }], 10),
    week(2, 'current', [{ dayIndex: 0, state: 'missed', workoutIds: [] }, { dayIndex: 1, state: 'open', workoutIds: [] }], 5),
    week(3, 'upcoming', [{ dayIndex: 0, state: 'upcoming', workoutIds: [] }]),
  ],
};

test('the grid names every cell, opens every session and lists only states in use', () => {
  const grid = attendanceGrid(GRID);
  assert.deepEqual(grid.weeks.map((item) => item.label), ['W1', 'W2', 'W3']);
  assert.deepEqual(grid.weeks.map((item) => item.current), [false, true, false]);
  assert.deepEqual(grid.rows.map((row) => row.summary), ['1 of 2 done', 'None due yet']);
  assert.equal(grid.rows[1].label, 'Day 2');
  assert.deepEqual(grid.rows.map((row) => row.missing), [false, true]);
  const [first, missed] = grid.rows[0].cells;
  assert.deepEqual(first.sessions.map((session) => [session.id, session.extra]), [['w1', false], ['w2', true]]);
  assert.match(first.sessions[0].label, /^Week 1: Short session, .*6 of 10 sets$/);
  assert.equal(missed.label, 'Week 2: Missed');
  assert.equal(grid.rows[1].cells[0].state, 'none');
  assert.ok(grid.extras);
  assert.deepEqual(grid.states.map(([state]) => state), ['short', 'missed', 'open', 'upcoming', 'none']);
});

test('weekly sets never show a value for a week that has not started', () => {
  const { sets } = attendanceGrid(GRID);
  assert.deepEqual(sets.map((item) => [item.value, item.fill, item.mark]), [[10, 50, 100], [5, 25, 100], [null, 0, 100]]);
  assert.equal(sets[1].label, 'Week 2: 5 of 20 planned sets so far');
  assert.equal(sets[2].label, 'Week 3: 20 sets planned');
  assert.deepEqual(attendanceGrid({}).rows, []);
});

test('muscles share one scale and stay planned-only before the first finished week', () => {
  const rows = muscleRows([
    { id: 'chest', label: 'Chest', planned: 10, actual: 7.4, weekly: [10, 1, 4.5] },
    { id: 'abs', label: 'Abs', planned: 0, actual: 5, weekly: [5, 5, 5] },
    { id: 'lats', label: 'Lats', planned: 5, actual: null, weekly: [] },
  ]);
  assert.deepEqual(rows.map((row) => row.fill), [74, 50, 0]);
  assert.deepEqual(rows.map((row) => row.mark), [100, null, 50]);
  assert.deepEqual(rows.map((row) => row.figure), ['7.4 of 10', '5, none planned', '5 planned']);
  assert.deepEqual(rows[0].weekly.map((item) => item.label), ['Week 1: 10 sets', 'Week 2: 1 set', 'Week 3: 4.5 sets']);
});

test('every headline percentage comes with its count', () => {
  const totals = {
    sessions: 34, sessionsDue: 45, sessionsPlanned: 48, attendancePct: 76, medianMinutes: 61, shortSessions: 1,
    lifts: { progressed: 9, held: 2, regressed: 1, noisy: 0 }, liftsJudged: 12, newBests: 1,
  };
  const exercises = [{ newBest: true }, { newBest: false }, { newBest: null }];
  const stats = resultStats({ totals, exercises, basis: 'scheduled', status: 'active' }, formatDuration);
  assert.deepEqual(stats.map((stat) => stat.value), ['34 of 45', '9 of 12', '1 of 2', '1h 1m']);
  assert.equal(stats[0].note, '76% of sessions due · 48 planned in total');
  assert.equal(stats[1].note, '2 no clear change · 1 went down');
  assert.match(stats[3].note, /^1 short session,/);

  // Extra sessions are named, and never stand in for a missed one.
  const extra = { ...totals, extraSessions: 3 };
  assert.equal(plannedDone(extra), 31);
  const busy = resultStats({ totals: extra, exercises, basis: 'scheduled', status: 'completed' }, formatDuration)[0];
  assert.deepEqual([busy.value, busy.note], ['31 of 45', '76% of sessions due · 3 extra']);

  const undated = resultStats({ totals: { ...totals, sessionsDue: 0, liftsJudged: 0, attendancePct: null }, exercises: [], basis: 'unscheduled', status: 'unscheduled' }, formatDuration);
  assert.deepEqual(undated.slice(0, 3).map((stat) => stat.value), ['34', '—', '—']);
  assert.equal(undated[0].note, 'No dates set, so no target');
});
