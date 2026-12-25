import test from 'node:test';
import assert from 'node:assert/strict';

import { analyzeExercise, exerciseKind, isResistance, repRangePosition, theilSen, workingSets } from '../server/program-progress.js';

const barbell = { id: 'b', type: 'weight_reps', equipment: 'barbell', primary_muscle_group: 'chest' };
const machine = { ...barbell, equipment: 'machine' };
const bodyweight = { id: 'r', type: 'reps_only', equipment: 'none', primary_muscle_group: 'chest' };
const hold = { id: 't', type: 'duration', equipment: 'none', primary_muscle_group: 'abdominals' };

const load = (weight_kg, reps = 10, type = 'normal') => ({ type, weight_kg, reps });
// One session a week; each item is a set or a list of sets.
const weekly = (items) => items.map((sets, index) => ({
  date: `d${index}`, day: index * 7, week: index + 1, workoutId: `w${index}`, sets: [sets].flat(),
}));
function analyze(template, items, options = {}) {
  const exposures = weekly(items);
  return analyzeExercise({ template, exposures, today: exposures.at(-1)?.day ?? 0, ...options });
}
const loads = (values, reps = 10) => values.map((value) => load(value, reps));
const reps = (values) => values.map((value) => ({ type: 'normal', reps: value }));
const seconds = (values) => values.map((value) => ({ type: 'normal', duration_seconds: value }));

test('the start and end figures are sets that were really done together', () => {
  // First three: 50x12 = 70, 60x6 = 72, 70x5 = 81.7. Last three: 80x12 = 112, 90x4 = 102,
  // 100x3 = 110. Separate medians of load and reps would end at 90 x 4, not the median session.
  const result = analyze(barbell, [load(50, 12), load(60, 6), load(70, 5), load(80, 12), load(90, 4), load(100, 3)]);
  assert.deepEqual([result.start.loadKg, result.start.reps], [60, 6]);
  assert.deepEqual([result.end.loadKg, result.end.reps], [100, 3]);
});

test('a steady climb progresses, measured between the medians of its ends', () => {
  // 60 kg x 10 = 80, and every 3 kg adds 4: 80, 84 ... 108.
  const result = analyze(barbell, loads([60, 63, 66, 69, 72, 75, 78, 81]));
  assert.equal(result.verdict, 'progressed');
  assert.equal(result.changePct, 23.8); // 84 -> 104
  assert.equal(result.marginPct, 3); // no wobble, eight exposures: the floor
  assert.equal(result.slopePctPerWeek, 4.76); // 4 / 84
  assert.deepEqual(result.start, { loadKg: 63, reps: 10, seconds: null, e1rmKg: 84 });
  assert.deepEqual(result.end, { loadKg: 78, reps: 10, seconds: null, e1rmKg: 104 });
  assert.deepEqual([result.sessionsSinceBest, result.daysSinceBest, result.stalled], [0, 0, false]);
});

test('under eight sessions the margin is at least 1.6 x 4.2%', () => {
  const held = analyze(barbell, loads([75, 75, 75, 80, 80, 80])); // +6.67%
  assert.deepEqual([held.verdict, held.changePct, held.marginPct], ['held', 6.7, 6.7]);
  assert.equal(analyze(barbell, loads([75, 75, 75, 81, 81, 81])).verdict, 'progressed'); // +8%
  assert.equal(analyze(barbell, loads([81, 81, 81, 75, 75, 75])).verdict, 'regressed'); // -7.4%
  const few = analyze(barbell, loads([60, 70, 80, 90, 100]));
  assert.deepEqual([few.verdict, few.changePct, few.start, few.end], ['too_few', null, null, null]);
});

test('a wobble wider than the change is noisy, not held', () => {
  // Performance 140 or 100 around a flat line at 120: 1.6 x 1.4826 x 16.67% = 39.5%.
  const result = analyze(barbell, loads([105, 75, 105, 75, 75, 105, 75, 105]));
  assert.deepEqual([result.verdict, result.changePct, result.marginPct], ['noisy', 0, 39.5]);
});

test('a long flat stretch before a jump still counts as progress', () => {
  const result = analyze(barbell, loads([60, 60, 60, 60, 60, 60, 60, 60, 60, 70, 70]));
  assert.deepEqual([result.verdict, result.changePct, result.slopePctPerWeek], ['progressed', 16.7, 0]);
});

test('repetitions need 10% and two reps; time needs 10%', () => {
  assert.equal(analyze(bodyweight, reps([8, 8, 8, 9, 9, 9])).verdict, 'held'); // 12.5%, one rep
  const up = analyze(bodyweight, reps([20, 20, 20, 22, 22, 22])); // exactly 10% and two reps
  assert.deepEqual([up.kind, up.verdict, up.changePct, up.marginPct], ['reps', 'progressed', 10, 10]);
  assert.equal(analyze(bodyweight, reps([30, 30, 30, 32, 32, 32])).verdict, 'held'); // two reps, 6.7%
  const plank = analyze(hold, seconds([60, 60, 60, 66, 66, 66]));
  assert.deepEqual([plank.kind, plank.verdict, plank.end.seconds, plank.last.seconds], ['time', 'progressed', 66, 66]);
  assert.equal(analyze(hold, seconds([60, 60, 60, 65, 65, 65])).verdict, 'held');
});

test('large jumps on a machine split the series, and only a dominant run is judged', () => {
  const partial = analyze(machine, loads([20, 20, 20, 40, 40, 40, 40, 40, 40, 40])); // 7 of 10
  assert.deepEqual([partial.verdict, partial.comparable, partial.start.loadKg], ['held', 'partial', 40]);
  assert.deepEqual(partial.series.map(({ run }) => run), [0, 0, 0, 1, 1, 1, 1, 1, 1, 1]);
  assert.deepEqual(partial.series.map(({ scored }) => scored).slice(2, 4), [false, true]);

  const mixed = analyze(machine, loads([20, 20, 20, 20, 40, 40, 40, 40, 40, 40]), { earlier: [{ day: -7, sets: [load(10)] }] }); // 6 of 10
  assert.deepEqual([mixed.verdict, mixed.comparable, mixed.changePct, mixed.best, mixed.newBest, mixed.stalled],
    ['not_comparable', 'none', null, null, null, false]);

  // The same loads on a barbell are one series, and a 3 kg step is not a new machine.
  assert.equal(analyze(barbell, loads([20, 20, 20, 20, 40, 40, 40, 40, 40, 40])).verdict, 'progressed');
  assert.equal(analyze(machine, loads([10, 10, 10, 13, 13, 13])).comparable, 'full');
});

test('steady steps up on a coarse stack are progress, not other machines', () => {
  const climb = analyze(machine, loads([15, 15, 15, 20, 20, 20, 25, 25, 25, 30]));
  assert.deepEqual([climb.verdict, climb.comparable, climb.changePct], ['progressed', 'full', 66.7]); // 15 -> 25
  // The same steps count as jumps once a load also falls like that.
  assert.equal(analyze(machine, loads([15, 15, 15, 20, 20, 15, 20, 20])).verdict, 'not_comparable');
  const runs = (values) => analyze(machine, loads(values)).series.map(({ run }) => run);
  assert.deepEqual(runs([20, 29]), [0, 0]); // 45%
  assert.deepEqual(runs([20, 30]), [0, 1]); // 50%
  assert.deepEqual(runs([25, 20]), [0, 1]); // a drop splits on its own
});

test('an exercise with enough sessions but no scorable sets is not scored, not too few', () => {
  assert.equal(analyze(barbell, loads(Array(8).fill(40), 25)).verdict, 'not_scored');
  assert.equal(analyze(barbell, loads(Array(5).fill(40), 25)).verdict, 'too_few');
});

test('the last session shows only sets done at its heaviest load', () => {
  const ramp = [load(100, 5), load(80, 10), load(70, 12)];
  const { last } = analyze(barbell, [ramp], { repMin: 8, repMax: 10 });
  assert.deepEqual([last.loadKg, last.reps, last.sets, last.range], [100, [5], 1, 'below']);
  const drop = analyze(barbell, [[load(60, 8), load(60, 7), load(80, 12, 'dropset')]], { repMin: 6, repMax: 8 }).last;
  assert.deepEqual([drop.loadKg, drop.reps, drop.sets, drop.range], [60, [8, 7], 2, 'within']);
  assert.deepEqual(analyze(bodyweight, [reps([12, 10])]).last.reps, [12, 10]);
});

test('only plain working sets of 1-20 reps are scored', () => {
  const logged = { sets: [load(200, 10, 'warmup'), null, load(50, 10), load(80, 10, 'dropset')] };
  assert.equal(workingSets(logged).length, 2);
  const result = analyze(barbell, [[load(100, 1), load(90, 1)], workingSets(logged), load(50, 25)]);
  assert.deepEqual(result.series.map(({ performance }) => performance), [100, 66.7, null]);
  assert.deepEqual(result.series.map(({ scored }) => scored), [true, true, false]);
  assert.equal(result.exposures, 3);
  // Above ten reps the estimated 1RM is not shown, but the change still is.
  const high = analyze(barbell, loads([50, 50, 50, 60, 60, 60], 15));
  assert.deepEqual([high.verdict, high.start.e1rmKg, high.best.e1rmKg], ['progressed', null, null]);
});

test('a lift stalls at six sessions and 28 days without a new best', () => {
  const flat = loads([70, 80, 78, 78, 78, 78, 78, 78]);
  assert.deepEqual([analyze(barbell, flat).stalled, analyze(barbell, flat).sessionsSinceBest], [true, 6]);
  assert.equal(analyze(barbell, flat.slice(0, -1)).stalled, false); // five sessions
  const quick = weekly(flat).map((entry, index) => ({ ...entry, day: index * 4 }));
  assert.equal(analyzeExercise({ template: barbell, exposures: quick, today: 31 }).stalled, false); // 27 days
  assert.equal(analyzeExercise({ template: barbell, exposures: quick, today: 32 }).stalled, true);
});

test('a new best needs earlier history to beat', () => {
  const items = loads([60, 62, 61]);
  assert.equal(analyze(barbell, items).newBest, null);
  assert.equal(analyze(barbell, items, { earlier: [{ day: -7, sets: [load(61)] }] }).newBest, true);
  assert.equal(analyze(barbell, items, { earlier: [{ day: -7, sets: [load(62)] }] }).newBest, false);
  assert.equal(analyze(barbell, items.slice(0, 2), { earlier: [{ day: -7, sets: [load(61)] }] }).newBest, null); // two sessions
  // Earlier history on what looks like another machine proves nothing.
  assert.equal(analyze(machine, items, { earlier: [{ day: -7, sets: [load(30)] }] }).newBest, null);
});

test('kinds and conditioning follow the template type, and loads where it leaves a choice', () => {
  const exposures = (sets) => weekly(sets);
  assert.equal(exerciseKind(barbell, exposures(loads([20, 20, 0]))), 'load');
  assert.equal(exerciseKind(barbell, exposures(loads([20, 0]))), 'reps');
  const weighted = { type: 'bodyweight_weighted' };
  assert.equal(exerciseKind(weighted, exposures(reps([8, 9]))), 'reps');
  assert.equal(exerciseKind(weighted, exposures(loads([5, 10]))), 'other');
  for (const type of ['bodyweight_assisted', 'short_distance_weight', undefined]) assert.equal(exerciseKind({ type }), 'other');
  assert.equal(analyze({ type: 'bodyweight_assisted' }, loads([20, 20, 20, 10, 10, 10])).verdict, 'not_scored');

  assert.equal(isResistance(undefined), true);
  assert.equal(isResistance(hold), true);
  assert.equal(isResistance({ type: 'short_distance_weight', primary_muscle_group: 'forearms' }), true);
  assert.equal(isResistance({ type: 'duration', primary_muscle_group: 'other' }), false);
  assert.equal(isResistance({ type: 'weight_reps', primary_muscle_group: 'cardio' }), false);
  assert.equal(isResistance({ type: 'steps_duration', primary_muscle_group: 'quadriceps' }), false);
});

test('the last session is placed in its rep range', () => {
  const sets = (values) => reps(values);
  assert.equal(repRangePosition(sets([12, 12, 13]), 8, 12), 'top');
  assert.equal(repRangePosition(sets([12, 12, 6]), 8, 12), 'within');
  assert.equal(repRangePosition(sets([12, 7, 6]), 8, 12), 'below');
  assert.equal(repRangePosition(sets([20]), 8, null), 'within'); // open range has no top
  assert.equal(repRangePosition(sets([20]), null, null), null);
});

test('Theil-Sen ignores one wild point and same-day pairs', () => {
  const line = theilSen([{ x: 0, y: 1 }, { x: 1, y: 2 }, { x: 2, y: 50 }, { x: 3, y: 4 }, { x: 4, y: 5 }]);
  assert.deepEqual(line, { slope: 1, intercept: 1 });
  assert.deepEqual(theilSen([{ x: 1, y: 2 }, { x: 1, y: 4 }]), { slope: 0, intercept: 3 });
});
