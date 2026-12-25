// Pure logic for Workout › Program analysis: which program to open, the words
// for each verdict, the shared change scale and the attendance grid. No DOM, no
// fetch, so all of it is unit tested. The payload is documented in
// docs/program-analysis.md; its loads are kilograms and convert here.

import { MISSING, dateLabel, formatDay, formatLoad, formatNumber, formatSeconds, plural } from './format.js';
import { programTimeline } from './program-timeline.js';

/** Verdicts that rest on enough comparable sessions to be compared with noise. */
const JUDGED = new Set(['progressed', 'held', 'regressed', 'noisy']);
/** Changes past this many percent pin to the end of the scale, so one lift
 *  cannot flatten every other row. The number beside it is always exact. */
const SCALE_LIMIT = 60;
const SCALE_FLOOR = 10;
/** The comparable ends of a series: the median of this many sessions. */
const END_SESSIONS = 3;

/* -------------------------------------------------------- choosing a program */

/** The program id in `#program-analysis/<id>`, or '' when absent or malformed. */
export function requestedProgramId(hash) {
  const [route, id = ''] = String(hash || '').replace(/^#/, '').split('/');
  if (route !== 'program-analysis' || !id) return '';
  try { return decodeURIComponent(id); } catch { return ''; }
}

export function programHash(id) { return `#program-analysis/${encodeURIComponent(id)}`; }

const STATUS_ORDER = { active: 0, completed: 1, unscheduled: 2, upcoming: 3 };

/** Running first, then finished (last ended first), undated, and upcoming (soonest first). */
export function orderPrograms(programs, now = new Date()) {
  return (programs || [])
    .map((program) => ({ program, timeline: programTimeline(program, now) }))
    .sort((a, b) => {
      const status = STATUS_ORDER[a.timeline.status] - STATUS_ORDER[b.timeline.status];
      if (status) return status;
      if (a.timeline.status === 'active') return b.timeline.startDate.localeCompare(a.timeline.startDate);
      if (a.timeline.status === 'completed') return b.timeline.endDate.localeCompare(a.timeline.endDate);
      if (a.timeline.status === 'upcoming') return a.timeline.startDate.localeCompare(b.timeline.startDate);
      return 0;
    })
    .map(({ program, timeline }) => ({ id: String(program.id), title: program.title || 'Untitled program', status: timeline.status }));
}

/** The requested program when it exists, else the first in `orderPrograms`. */
export function resolveProgramId(programs, requested, now = new Date()) {
  const ordered = orderPrograms(programs, now);
  return (ordered.find((program) => program.id === requested) || ordered[0])?.id || '';
}

/* --------------------------------------------------------------------- words */

const VERDICT_LABELS = {
  load: { progressed: 'Stronger', regressed: 'Weaker' },
  reps: { progressed: 'More reps', regressed: 'Fewer reps' },
  time: { progressed: 'Longer sets', regressed: 'Shorter sets' },
};
const SHARED_LABELS = {
  held: 'No clear change',
  noisy: 'Too variable to tell',
  too_few: 'Too few sessions',
  not_comparable: 'Not comparable',
  not_scored: 'Not scored',
};
const VERDICT_TONES = { progressed: 'positive', regressed: 'warn' };

/** `{ label, tone }` for a verdict pill; `tone` is a `pill--*` suffix. */
export function verdictCopy(exercise) {
  if (!exercise.exposures) return { label: exercise.adherence?.opportunities ? 'Not done' : 'Not due yet', tone: 'neutral' };
  const { verdict, kind } = exercise;
  return {
    label: VERDICT_LABELS[kind]?.[verdict] || VERDICT_LABELS.load[verdict] || SHARED_LABELS[verdict] || 'Not scored',
    tone: VERDICT_TONES[verdict] || 'neutral',
  };
}

const UNSCORABLE_REASONS = {
  load: 'Fewer than six sessions had a set that can be scored: sets above 20 reps and drop sets are left out.',
  reps: 'Fewer than six sessions have reps logged.',
  time: 'Fewer than six sessions have a time logged.',
};

/** One sentence under an opened row saying what the verdict rests on. */
export function verdictReason(exercise) {
  const { verdict, exposures } = exercise;
  const margin = marginText(exercise.marginPct, 1);
  const change = signedPercent(exercise.changePct, 1);
  const partial = exercise.comparable === 'partial' ? ' Sessions with very different loads are left out.' : '';
  if (!exposures) return exercise.adherence?.opportunities ? 'Planned, but not logged in this program.' : 'Planned. No session with it has been done yet.';
  if (verdict === 'progressed' || verdict === 'regressed') return `${change} between the first and last three sessions, more than its normal variation of ${margin}.${partial}`;
  if (verdict === 'held') return `${change} between the first and last three sessions, which is not a clear change against its normal variation of ${margin}.${partial}`;
  if (verdict === 'noisy') return `This exercise varies by ${margin} from session to session, so ${change} says little either way.`;
  if (verdict === 'too_few') return `${plural(exposures, 'session')} logged. A verdict needs six.`;
  if (verdict === 'not_comparable') return 'The load jumps between sessions as if on different machines, so the numbers cannot be compared.';
  // A scorable kind lands here when enough sessions were logged, but too few with a set to score.
  if (UNSCORABLE_REASONS[exercise.kind]) return `${UNSCORABLE_REASONS[exercise.kind]} The sets are counted but not scored.`;
  return 'This type of exercise is counted but not scored.';
}

/**
 * `+23%`, `−4%`, `0%`, with a real minus sign. Whole numbers, so a column of
 * them has one precision; `decimals: 1` gives the exact figure for a sentence.
 */
export function signedPercent(value, decimals = 0) {
  if (value == null) return MISSING;
  // Rounded before the sign is dropped, as the server's sentences are.
  const text = formatNumber(Math.abs(decimals ? value : Math.round(value)), decimals);
  if (text === '0') return '0%';
  return `${value > 0 ? '+' : '−'}${text}%`;
}

/** The margin of normal variation: `±6%`. */
export function marginText(value, decimals = 0) {
  return value == null ? MISSING : `±${formatNumber(Math.abs(value), decimals)}%`;
}

/** One working set in the reader's unit: `65 kg × 8`, `12 reps`, `45 s`. */
export function setText(set, unit = 'kg') {
  if (!set) return MISSING;
  const reps = set.reps == null ? null : formatNumber(set.reps, 1);
  if (set.loadKg > 0) {
    const load = `${formatLoad(set.loadKg, unit)} ${unit}`;
    if (reps != null) return `${load} × ${reps}`;
    return set.seconds == null ? load : `${load} · ${formatSeconds(set.seconds)}`;
  }
  if (reps != null) return `${reps} ${reps === '1' ? 'rep' : 'reps'}`;
  return set.seconds == null ? MISSING : formatSeconds(set.seconds);
}

/** The latest session's working sets: `65 kg × 8, 8, 7`. */
export function lastSetsText(last, unit = 'kg') {
  if (!last) return MISSING;
  const reps = Array.isArray(last.reps) ? last.reps.filter((value) => value != null) : [];
  if (!reps.length) return setText({ ...last, reps: null }, unit);
  const list = reps.map((value) => formatNumber(value)).join(', ');
  return last.loadKg > 0 ? `${formatLoad(last.loadKg, unit)} ${unit} × ${list}` : `${list} reps`;
}

export function repRangeText(min, max) {
  if (min == null && max == null) return MISSING;
  if (min == null || max == null || min === max) return formatNumber(max ?? min);
  return `${formatNumber(min)}–${formatNumber(max)}`;
}

const RANGE_LABELS = { below: 'Below', within: 'Within', top: 'Met top of' };
/** Where the last session landed in its planned reps: `Met top of 8–10`. */
export function rangeText({ range, repMin, repMax }) {
  const reps = repRangeText(repMin, repMax);
  return RANGE_LABELS[range] && reps !== MISSING ? `${RANGE_LABELS[range]} ${reps}` : reps;
}

/** The sets at the top load, under a header that names the unit: `65 × 8, 3 sets`. */
export function startingSets({ loadKg, reps, sets }, unit = 'kg') {
  const work = loadKg > 0 ? `${formatLoad(loadKg, unit)} × ${formatNumber(reps)}` : `${formatNumber(reps)} ${reps === 1 ? 'rep' : 'reps'}`;
  return `${work}, ${plural(sets, 'set')}`;
}

/** `10 of 13 done · 2 swapped · 1 skipped`; an unplanned lift counts sessions,
 *  and a lift whose day has not come up yet says nothing. */
export function adherenceText(exercise) {
  const counts = exercise.adherence;
  if (!counts) return `${plural(exercise.exposures, 'session')} · not in the plan`;
  if (!counts.opportunities) return '';
  return [
    `${counts.performed} of ${counts.opportunities} done`,
    counts.swapped ? `${counts.swapped} swapped` : '',
    counts.skipped ? `${counts.skipped} skipped` : '',
  ].filter(Boolean).join(' · ');
}

/** One label beside the verdict: a new best, or how long since the last one.
 *  A lift that went down has no new best either; its verdict already says more. */
export function exerciseTag(exercise) {
  const since = plural(exercise.sessionsSinceBest, 'session');
  if (exercise.newBest) return exercise.stalled ? `New best ${since} ago` : 'New best';
  return exercise.stalled && exercise.verdict !== 'regressed' ? `No new best in ${since}` : '';
}

/* ----------------------------------------------------------------- exercises */

/** Judged lifts in payload order, and everything without a verdict. */
export function splitExercises(exercises) {
  const judged = [], rest = [];
  for (const exercise of exercises || []) (JUDGED.has(exercise.verdict) ? judged : rest).push(exercise);
  return { judged, rest };
}

/** `5 too few sessions · 2 not comparable · 1 not done`, most common first. */
export function restSummary(rest) {
  const counts = new Map();
  for (const exercise of rest) {
    const { label } = verdictCopy(exercise);
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]).map(([label, count]) => `${count} ${label.toLowerCase()}`).join(' · ');
}

/**
 * One percent scale for every judged row, wide enough for each change and its
 * margin, rounded outwards to a tick and capped at `SCALE_LIMIT`.
 */
export function changeScale(exercises) {
  let low = -SCALE_FLOOR, high = SCALE_FLOOR;
  for (const { changePct, marginPct } of exercises) {
    low = Math.min(low, changePct ?? 0, -(marginPct ?? 0));
    high = Math.max(high, changePct ?? 0, marginPct ?? 0);
  }
  low = Math.max(low, -SCALE_LIMIT);
  high = Math.min(high, SCALE_LIMIT);
  // Five labels are what fits above the strip without touching.
  const bounds = (step) => [Math.floor(low / step) * step, Math.ceil(high / step) * step];
  const step = [10, 20, 30].find((size) => (bounds(size)[1] - bounds(size)[0]) / size <= 4) || 30;
  const [min, max] = bounds(step);
  const ticks = [];
  for (let value = min; value <= max; value += step) ticks.push(value);
  return { min, max, ticks };
}

/** Position of a percentage on the scale as 0–100, pinned to its ends. */
export function scalePosition(value, scale) {
  const clamped = Math.min(scale.max, Math.max(scale.min, value));
  return ((clamped - scale.min) / (scale.max - scale.min)) * 100;
}

/** Everything a change strip draws, as 0–100 positions. */
export function changeGeometry(exercise, scale) {
  const change = exercise.changePct ?? 0, margin = exercise.marginPct ?? 0;
  const zero = scalePosition(0, scale), at = scalePosition(change, scale);
  return {
    zero,
    at,
    bandFrom: scalePosition(-margin, scale),
    bandTo: scalePosition(margin, scale),
    stemFrom: Math.min(zero, at),
    stemTo: Math.max(zero, at),
    overflow: change > scale.max ? 'high' : change < scale.min ? 'low' : null,
  };
}

/** Every measured session grouped by comparable run, in date order. A point's
 *  `scored` flag says whether the verdict used it, not whether it can be drawn. */
export function seriesRuns(series) {
  const runs = new Map();
  for (const point of series || []) {
    if (point.performance == null) continue;
    const key = point.run ?? 0;
    if (!runs.has(key)) runs.set(key, []);
    runs.get(key).push(point);
  }
  return [...runs.values()];
}

/**
 * The band of normal variation around where a judged lift started: the median
 * of the first three sessions of the run the verdict uses, plus or minus its
 * margin. Null without a verdict to support it.
 */
export function startBand(exercise) {
  if (!JUDGED.has(exercise.verdict) || exercise.marginPct == null) return null;
  const run = (exercise.series || []).filter((point) => point.scored !== false && point.performance != null);
  if (run.length < END_SESSIONS * 2) return null;
  const level = run.slice(0, END_SESSIONS).map((point) => point.performance).sort((a, b) => a - b)[1];
  const spread = level * (exercise.marginPct / 100);
  return { level, from: level - spread, to: level + spread };
}

/* ---------------------------------------------------------------- attendance */

/** The state vocabulary, in legend order. */
export const DAY_STATES = [
  ['done', 'Done'],
  ['short', 'Short session'],
  ['missed', 'Missed'],
  ['open', 'Still open this week'],
  ['upcoming', 'Upcoming'],
  ['none', 'No session'],
];
const STATE_LABEL = Object.fromEntries(DAY_STATES);

/**
 * Weeks across, program days down. Each cell lists the sessions it holds, the
 * planned one first, so every session of a busy week can be opened.
 */
export function attendanceGrid(analysis) {
  const weeks = (analysis.weeks || []).map((week) => ({
    label: `W${week.week}`,
    name: `Week ${week.week}`,
    range: `${formatDay(week.startDate)} – ${formatDay(week.endDate)}`,
    state: week.state,
    current: week.state === 'current',
  }));
  const missing = new Set((analysis.plan?.days || []).filter((day) => day.missing).map((day) => day.index));
  const used = new Set();
  let extras = false;
  const rows = (analysis.days || []).map((day) => ({
    label: day.label || `Day ${day.dayIndex + 1}`,
    title: day.title || '',
    missing: missing.has(day.dayIndex),
    summary: day.due ? `${day.done} of ${day.due} done` : analysis.basis === 'scheduled' && !day.done ? 'None due yet' : plural(day.done || 0, 'session'),
    cells: (analysis.weeks || []).map((week) => {
      const cell = (week.days || []).find((item) => item.dayIndex === day.dayIndex) || { state: 'none', workoutIds: [] };
      const ids = cell.workoutIds || [];
      used.add(cell.state);
      if (ids.length > 1) extras = true;
      const sets = cell.setsPlanned && ids.length ? `, ${cell.sets} of ${cell.setsPlanned} sets` : '';
      const date = cell.date ? `, ${dateLabel(cell.date, { weekday: 'short', month: 'short', day: 'numeric' })}` : '';
      return {
        state: cell.state,
        label: `Week ${week.week}: ${STATE_LABEL[cell.state] || STATE_LABEL.none}${date}${sets}`,
        sessions: ids.map((id, index) => ({
          id: String(id),
          extra: index > 0,
          label: index ? `Week ${week.week}: Extra session` : `Week ${week.week}: ${STATE_LABEL[cell.state]}${date}${sets}`,
        })),
      };
    }),
  }));
  const max = Math.max(1, ...(analysis.weeks || []).flatMap((week) => [week.sets || 0, week.setsPlanned || 0]));
  const sets = (analysis.weeks || []).map((week) => {
    const upcoming = week.state === 'upcoming';
    const planned = week.setsPlanned || null;
    const plan = planned ? ` of ${formatNumber(planned)} planned` : '';
    return {
      value: upcoming ? null : week.sets || 0,
      planned,
      fill: upcoming ? 0 : ((week.sets || 0) / max) * 100,
      mark: planned ? (planned / max) * 100 : null,
      current: week.state === 'current',
      label: `Week ${week.week}: ${upcoming ? `${formatNumber(planned || 0)} sets planned` : `${formatNumber(week.sets || 0)}${plan} sets${week.state === 'current' ? ' so far' : ''}`}`,
    };
  });
  return { weeks, rows, sets, extras, states: DAY_STATES.filter(([key]) => used.has(key)) };
}

/* ------------------------------------------------------------------- muscles */

/** Rows on one shared scale; `actual` stays null before the first finished week. */
export function muscleRows(muscles) {
  const rows = muscles || [];
  const max = Math.max(1, ...rows.flatMap((row) => [row.actual || 0, row.planned || 0]));
  return rows.map((row) => {
    const weekly = row.weekly || [];
    const top = Math.max(1, row.planned || 0, ...weekly);
    return {
      id: row.id,
      label: row.label,
      actual: row.actual,
      planned: row.planned,
      fill: ((row.actual || 0) / max) * 100,
      mark: row.planned ? (row.planned / max) * 100 : null,
      figure: muscleFigure(row),
      weekly: weekly.map((value, index) => ({ value, height: (value / top) * 100, label: `Week ${index + 1}: ${formatNumber(value, 1)} ${value === 1 ? 'set' : 'sets'}` })),
      weeklyMark: row.planned ? (row.planned / top) * 100 : null,
    };
  });
}

function muscleFigure(row) {
  const planned = row.planned ? formatNumber(row.planned, 1) : null;
  if (row.actual == null) return planned ? `${planned} planned` : MISSING;
  return planned ? `${formatNumber(row.actual, 1)} of ${planned}` : `${formatNumber(row.actual, 1)}, none planned`;
}

/* --------------------------------------------------------------------- stats */

/**
 * Planned sessions that were done. `totals.sessions` counts every matched one,
 * and an extra session must not make up for a missed one.
 */
export function plannedDone(totals) { return totals.sessions - (totals.extraSessions || 0); }

/** The four headline figures. A percentage never appears without its count. */
export function resultStats(analysis, formatDuration) {
  const { totals, basis, status } = analysis;
  const lifts = totals.lifts || {};
  const due = totals.sessionsDue;
  const scheduled = basis === 'scheduled';
  const extra = totals.extraSessions ? `${totals.extraSessions} extra` : '';
  const planned = status === 'active' && totals.sessionsPlanned ? `${totals.sessionsPlanned} planned in total` : '';
  // `newBest` is null where nothing was logged earlier, so those cannot count.
  const withHistory = (analysis.exercises || []).filter((exercise) => exercise.newBest != null).length;
  const other = [
    lifts.held ? `${lifts.held} no clear change` : '',
    lifts.regressed ? `${lifts.regressed} went down` : '',
    lifts.noisy ? `${lifts.noisy} too variable` : '',
  ].filter(Boolean).join(' · ');
  return [
    {
      label: 'Sessions done',
      value: scheduled && due ? `${plannedDone(totals)} of ${due}` : formatNumber(totals.sessions),
      note: !scheduled ? 'No dates set, so no target'
        : due ? [`${totals.attendancePct}% of sessions due`, extra, planned].filter(Boolean).join(' · ') : planned || 'None due yet',
    },
    {
      label: 'Exercises improved',
      value: totals.liftsJudged ? `${lifts.progressed || 0} of ${totals.liftsJudged}` : MISSING,
      note: totals.liftsJudged ? other || 'Every exercise that could be judged' : 'An exercise needs six sessions to be judged',
    },
    {
      label: 'New bests',
      value: withHistory ? `${totals.newBests || 0} of ${withHistory}` : MISSING,
      note: withHistory ? 'Exercises that beat everything logged before' : 'No earlier sessions to compare with',
    },
    {
      label: 'Median session time',
      value: formatDuration(totals.medianMinutes),
      note: totals.shortSessions ? `${plural(totals.shortSessions, 'short session')}, under 70% of planned sets` : 'No short sessions',
    },
  ];
}
