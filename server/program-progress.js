// Pure statistics for one exercise inside a program: what each session showed,
// how much the exercise normally wobbles, and whether the change is larger than
// that. The rules and their reasons are in docs/program-analysis.md.
import { isWorkingSet } from '../public/analytics.js';
import { MAPPED_MUSCLES, normalizeMuscleId } from '../public/muscle-coverage.js';

export const EXPOSURES_NEEDED = 6;
const END_SIZE = 3;
const MIN_MARGIN_PCT = 3;
const MIN_COUNT_MARGIN_PCT = 10;
const MIN_REP_CHANGE = 2;
const NOISY_MARGIN_PCT = 10;
const NOISE_FACTOR = 1.6;
// Median test-retest variation of a tested 1RM, used until there are enough
// sessions to measure the exercise's own wobble.
const DEFAULT_NOISE_PCT = 4.2;
const OWN_NOISE_EXPOSURES = 8;
const MAX_SCORED_REPS = 20;
const MAX_E1RM_REPS = 10;
const MACHINE_JUMP = { ratio: 0.2, kg: 5, clearRatio: 0.5 };
const RUN_SHARE = 0.7;
const NEW_BEST_EXPOSURES = 3;
const STALL = { exposures: 6, days: 28 };
// Thresholds are inclusive; this keeps 7.000000000000001 from failing "at 7".
const EPSILON = 1e-9;

const mapped = new Set(MAPPED_MUSCLES);

export function round(value, decimals = 0) {
  if (value === null || !Number.isFinite(value)) return null;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor + 0;
}

export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function positive(value) {
  const number = value === null || value === '' ? NaN : Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function templateType(template) {
  return String(template?.type ?? '').toLowerCase();
}

/** Conditioning and mobility are never counted as sets, scored, skipped or swapped. */
export function isResistance(template) {
  if (!template) return true;
  const type = templateType(template);
  const muscle = normalizeMuscleId(template.primary_muscle_group);
  if (muscle === 'cardio') return false;
  if (type !== 'short_distance_weight' && /(distance|steps|floors)/.test(type)) return false;
  return !(type === 'duration' && !mapped.has(muscle));
}

export function workingSets(exercise) {
  return (Array.isArray(exercise?.sets) ? exercise.sets : []).filter((set) => set && typeof set === 'object' && isWorkingSet(set));
}

const isDropSet = (set) => /^drop/.test(String(set?.type ?? '').toLowerCase());
const hasLoad = (set) => positive(set.weight_kg) !== null && positive(set.reps) !== null;

export function exerciseKind(template, exposures = []) {
  const type = templateType(template);
  if (type === 'duration') return 'time';
  const mostlyLoaded = exposures.filter(({ sets }) => sets.some(hasLoad)).length * 2 > exposures.length;
  if (type === 'weight_reps') return mostlyLoaded || !exposures.length ? 'load' : 'reps';
  if (type === 'reps_only' || type === 'bodyweight_reps') return 'reps';
  // The added weight is only part of what is lifted, so its percentage change
  // would overstate progress many times over. Without added weight, reps work.
  if (type === 'bodyweight_weighted') return mostlyLoaded ? 'other' : 'reps';
  return 'other';
}

function epley(load, reps) {
  return reps === 1 ? load : load * (1 + reps / 30);
}

// The set that stands for a session, plus the top load used to spot machines.
function bestSet(kind, sets) {
  let best = null;
  for (const set of sets) {
    const loadKg = positive(set.weight_kg);
    const reps = positive(set.reps);
    const seconds = positive(set.duration_seconds);
    let performance = null;
    if (kind === 'load' && loadKg && reps && reps <= MAX_SCORED_REPS && !isDropSet(set)) performance = epley(loadKg, reps);
    if (kind === 'reps') performance = reps;
    if (kind === 'time') performance = seconds;
    if (performance !== null && (!best || performance > best.performance)) best = { loadKg, reps, seconds, performance };
  }
  return best;
}

function topLoad(sets) {
  const loads = sets.filter((set) => !isDropSet(set)).map((set) => positive(set.weight_kg)).filter(Boolean);
  return loads.length ? Math.max(...loads) : null;
}

// The sets done at the heaviest load, so a load is never shown next to reps
// that were done with another one.
function topSets(sets) {
  const straight = sets.filter((set) => !isDropSet(set));
  const pool = straight.length ? straight : sets;
  const loadKg = topLoad(pool);
  return { loadKg, sets: loadKg === null ? pool : pool.filter((set) => positive(set.weight_kg) === loadKg) };
}

function loadStep(from, to) {
  const large = Math.abs(to - from) >= MACHINE_JUMP.kg - EPSILON && Math.abs(to - from) / from >= MACHINE_JUMP.ratio - EPSILON;
  return large ? (to - from) / from : 0;
}

// Coarse stacks make honest progress come in large steps up. A step up only
// means another machine when loads also fall like that, or when it is huge.
function machineCheck(loads) {
  const hasDrop = loads.some((load, index) => index > 0 && loadStep(loads[index - 1], load) < 0);
  return (from, to) => {
    const step = loadStep(from, to);
    return step < 0 || (step > 0 && (hasDrop || step >= MACHINE_JUMP.clearRatio - EPSILON));
  };
}

/** Median of all pairwise slopes: one odd session cannot tilt the line. */
export function theilSen(points) {
  const slopes = [];
  for (let i = 0; i < points.length; i += 1) for (let j = i + 1; j < points.length; j += 1) {
    if (points[j].x !== points[i].x) slopes.push((points[j].y - points[i].y) / (points[j].x - points[i].x));
  }
  const slope = median(slopes) ?? 0;
  return { slope, intercept: median(points.map(({ x, y }) => y - slope * x)) ?? 0 };
}

function noisePct(points, line) {
  const residuals = points.map(({ x, y }) => {
    const fitted = line.slope * x + line.intercept;
    return fitted > 0 ? (Math.abs(y - fitted) / fitted) * 100 : 0;
  });
  const own = 1.4826 * (median(residuals) ?? 0);
  return points.length < OWN_NOISE_EXPOSURES ? Math.max(own, DEFAULT_NOISE_PCT) : own;
}

function judge(kind, run) {
  const points = run.map((entry) => ({ x: entry.day, y: entry.performance }));
  const line = theilSen(points);
  const start = median(points.slice(0, END_SIZE).map(({ y }) => y));
  const end = median(points.slice(-END_SIZE).map(({ y }) => y));
  const changePct = ((end - start) / start) * 100;
  const marginPct = Math.max(kind === 'load' ? MIN_MARGIN_PCT : MIN_COUNT_MARGIN_PCT, NOISE_FACTOR * noisePct(points, line));
  const outside = Math.abs(changePct) >= marginPct - EPSILON;
  const enough = outside && (kind !== 'reps' || Math.abs(end - start) >= MIN_REP_CHANGE);
  // A long flat stretch makes the median slope exactly zero even when the last
  // sessions are clearly better, so only an opposite slope blocks a verdict.
  const agrees = line.slope * changePct >= 0;
  const verdict = enough && agrees ? (changePct > 0 ? 'progressed' : 'regressed')
    : marginPct > NOISY_MARGIN_PCT + EPSILON && !outside ? 'noisy' : 'held';
  return { verdict, changePct, marginPct, slopePctPerWeek: ((line.slope * 7) / start) * 100 };
}

function splitRuns(series, isOther) {
  let run = 0;
  let previous = null;
  for (const entry of series) {
    if (!entry.set) continue;
    if (previous !== null && isOther(previous, entry.topLoad)) run += 1;
    entry.run = run;
    previous = entry.topLoad;
  }
  // An unscored session belongs with the scored one before it.
  for (const [index, entry] of series.entries()) if (!entry.set) entry.run = series[index - 1]?.run ?? 0;
}

function longestRun(scored) {
  const runs = new Map();
  for (const entry of scored) runs.set(entry.run, [...(runs.get(entry.run) ?? []), entry]);
  return [...runs.values()].reduce((best, run) => (run.length >= best.length ? run : best), []);
}

// Where a session's heaviest sets landed in the planned rep range. "Top" needs
// every one of them there, because that is the usual signal for adding load.
export function repRangePosition(sets, repMin, repMax) {
  const reps = sets.map((set) => positive(set.reps)).filter(Boolean);
  if (!reps.length || (repMin == null && repMax == null)) return null;
  if (repMax != null && reps.every((value) => value >= repMax)) return 'top';
  return median(reps) < (repMin ?? repMax) ? 'below' : 'within';
}

/**
 * Statistics for one exercise. `exposures` are the program's sessions with the
 * exercise, oldest first; `earlier` are those from before the program. Both hold
 * `{ day, sets }`: a calendar day number and the working sets; exposures add date, week and
 * workoutId. `today` is the day number ages are counted to.
 */
export function analyzeExercise({ template, exposures = [], earlier = [], today, repMin = null, repMax = null }) {
  const kind = exerciseKind(template, exposures);
  const series = exposures.map((exposure, index) => ({ ...exposure, index, set: bestSet(kind, exposure.sets), topLoad: topLoad(exposure.sets), run: 0 }));
  const isMachine = kind === 'load' && String(template?.equipment ?? '').toLowerCase() === 'machine';
  if (isMachine) splitRuns(series, machineCheck(series.filter(({ set }) => set).map(({ topLoad: top }) => top)));
  const scored = series.filter((entry) => entry.set).map((entry) => ({ ...entry, performance: entry.set.performance }));

  let run = longestRun(scored);
  let comparable = run.length === scored.length ? 'full' : 'partial';
  if (comparable === 'partial' && (run.length < EXPOSURES_NEEDED || run.length < scored.length * RUN_SHARE - EPSILON)) comparable = 'none';
  if (kind === 'other') comparable = 'none';
  if (comparable === 'none') run = [];

  // Enough sessions but too few scorable ones: more of the same will not help,
  // so this is not "too few".
  const unscorable = kind === 'other' || (scored.length < EXPOSURES_NEEDED && exposures.length >= EXPOSURES_NEEDED);
  const result = unscorable ? { verdict: 'not_scored' }
    : scored.length < EXPOSURES_NEEDED ? { verdict: 'too_few' }
      : comparable === 'none' ? { verdict: 'not_comparable' } : judge(kind, run);
  const judged = result.changePct !== undefined;

  // Above ten reps the formula drifts, so the estimate is only used internally.
  const showsE1rm = kind === 'load' && run.length > 0 && median(run.map(({ set }) => set.reps)) <= MAX_E1RM_REPS;
  const figures = ({ set }) => ({
    loadKg: round(set.loadKg, 2), reps: round(set.reps, 1), seconds: kind === 'time' ? round(set.seconds) : null,
    e1rmKg: showsE1rm ? round(set.performance, 1) : null,
  });
  // The set behind the median performance, so load and reps were really done
  // together. Three exposures always have a middle one.
  const middle = (entries) => figures(entries.toSorted((a, b) => a.performance - b.performance)[Math.floor(entries.length / 2)]);

  const bestIndex = run.reduce((best, entry, index) => (best < 0 || entry.performance > run[best].performance ? index : best), -1);
  const best = run[bestIndex] ?? null;
  const sessionsSinceBest = best ? run.length - 1 - bestIndex : null;
  const daysSinceBest = best ? today - best.day : null;

  const history = earlier.map((entry) => ({ performance: bestSet(kind, entry.sets)?.performance ?? null, topLoad: topLoad(entry.sets) }))
    .filter((entry) => entry.performance !== null);
  const otherMachine = isMachine && history.length > 0 && best
    && machineCheck([...history, ...scored].map(({ topLoad: top }) => top))(history.at(-1).topLoad, run[0].topLoad);
  const newBest = unscorable || exposures.length < NEW_BEST_EXPOSURES || !best || !history.length || otherMachine ? null
    : best.performance > Math.max(...history.map(({ performance }) => performance)) + EPSILON;

  const latest = exposures.at(-1);
  const heaviest = latest && topSets(latest.sets);
  const used = new Set(run.map(({ index }) => index));
  return {
    kind,
    exposures: exposures.length,
    verdict: result.verdict,
    comparable,
    changePct: judged ? round(result.changePct, 1) : null,
    marginPct: judged ? round(result.marginPct, 1) : null,
    slopePctPerWeek: judged ? round(result.slopePctPerWeek, 2) : null,
    start: judged ? middle(run.slice(0, END_SIZE)) : null,
    end: judged ? middle(run.slice(-END_SIZE)) : null,
    best: best && { date: best.date, ...figures(best) },
    newBest,
    stalled: run.length >= EXPOSURES_NEEDED && sessionsSinceBest >= STALL.exposures && daysSinceBest >= STALL.days,
    sessionsSinceBest,
    daysSinceBest,
    last: latest ? {
      date: latest.date,
      sets: heaviest.sets.length,
      loadKg: round(heaviest.loadKg, 2),
      reps: heaviest.sets.map((set) => positive(set.reps)).filter(Boolean),
      seconds: kind === 'time' ? round(bestSet('time', heaviest.sets)?.seconds ?? null) : null,
      range: kind === 'load' || kind === 'reps' ? repRangePosition(heaviest.sets, repMin, repMax) : null,
    } : null,
    series: series.map(({ index, date, week, workoutId, sets, set, topLoad: top, run: runIndex }) => ({
      date, week, workoutId,
      loadKg: round(set ? set.loadKg : top, 2),
      reps: set?.reps ?? null,
      seconds: kind === 'time' ? set?.seconds ?? null : null,
      performance: round(set?.performance ?? null, 1),
      sets: sets.length,
      run: runIndex,
      scored: used.has(index),
    })),
  };
}
