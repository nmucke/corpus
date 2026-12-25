// Pure assembly of a program analysis: the plan snapshot, attendance, exercise
// verdicts, weekly muscle sets, recovery context and the sentences built on
// them. No SQLite, no clock except `now`. docs/program-analysis.md is the
// contract for the payload and the reasons behind the rules.
import { createHash } from 'node:crypto';
import { durationMinutes, templateMap, workoutDate, workoutVolume } from '../public/analytics.js';
import { MAPPED_MUSCLES, buildMuscleCoverage, muscleLabel, normalizeMuscleId } from '../public/muscle-coverage.js';
import { localDateKey, matchingPrograms, programTimeline } from '../public/program-timeline.js';
import { EXPOSURES_NEEDED, analyzeExercise, isResistance, median, round, workingSets } from './program-progress.js';

// Bump when a rule changes, so stored analyses are recomputed.
export const ANALYSIS_VERSION = 1;

const DAY_MS = 24 * 60 * 60 * 1000;
const EPSILON = 1e-9;
const SHORT_SESSION_SHARE = 0.7;
const RECENT_DAYS = 28;
const VERDICTS = ['progressed', 'held', 'regressed', 'noisy', 'too_few', 'not_comparable', 'not_scored'];
const JUDGED = new Set(['progressed', 'held', 'regressed', 'noisy']);
const FINDING_LIMITS = { good: 4, watch: 5, info: 3 };
const RECOVERY_METRICS = [
  { key: 'sleep_minutes', label: 'Sleep', unit: 'min', decimals: 0 },
  { key: 'resting_hr', label: 'Resting heart rate', unit: 'bpm', decimals: 1 },
  { key: 'hrv_ms', label: 'HRV', unit: 'ms', decimals: 1 },
];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const list = (value) => (Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') : []);
const sum = (values) => values.reduce((total, value) => total + value, 0);
const finite = (value) => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));

// Dates are handled as whole calendar days, so a clock change never moves a
// session into another week.
function dayNumber(key) {
  const time = typeof key === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(key) ? Date.parse(`${key}T00:00:00Z`) : NaN;
  return Number.isNaN(time) ? null : time / DAY_MS;
}
const dayKey = (number) => new Date(number * DAY_MS).toISOString().slice(0, 10);

function validNow(now) {
  const date = new Date(now ?? NaN);
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

const templateId = (exercise) => String(exercise?.exercise_template_id ?? exercise?.title ?? 'unknown');

function repRange(sets) {
  const starts = [];
  const ends = [];
  for (const set of sets) {
    const fixed = finite(set.reps);
    const [from, to] = [finite(set.rep_range?.start), finite(set.rep_range?.end)];
    const ranged = from !== null || to !== null;
    const start = ranged ? from : fixed;
    const end = ranged ? to : fixed;
    if (start !== null) starts.push(start);
    if (end !== null) ends.push(end);
  }
  return { repMin: starts.length ? Math.min(...starts) : null, repMax: ends.length ? Math.max(...ends) : null };
}

const dayLabel = (day, index) => String(day.label || `Day ${index + 1}`);

/**
 * Snapshot of what the program asks for, taken from its saved routines. A day
 * whose routine is gone keeps what `previousPlan` had for that routine.
 */
export function buildPlan(program, routines, exerciseTemplates, now, previousPlan = null) {
  const templates = templateMap(list(exerciseTemplates));
  const routineById = new Map(list(routines).map((routine) => [routine.id, routine]));
  const programDays = list(program?.days);
  const days = programDays.map((day, index) => {
    const routine = routineById.get(day.routineId);
    const previous = routine ? null : list(previousPlan?.days).find((entry) => entry.routineId === day.routineId && !entry.missing);
    if (previous) return {
      index, label: dayLabel(day, index), routineId: day.routineId, title: previous.title, missing: false, kept: true,
      sets: previous.sets, exercises: list(previous.exercises).map((exercise) => ({ ...exercise })),
    };
    const exercises = new Map();
    for (const exercise of list(routine?.exercises)) {
      const template = templates.get(String(exercise.exercise_template_id));
      if (!isResistance(template)) continue;
      const id = templateId(exercise);
      const entry = exercises.get(id) ?? { exercise, template, sets: [] };
      entry.sets.push(...workingSets(exercise));
      exercises.set(id, entry);
    }
    const entries = [...exercises].map(([id, { exercise, template, sets }], position) => ({
      templateId: id,
      title: String(exercise.title || template?.title || 'Untitled exercise'),
      position,
      sets: sets.length,
      ...repRange(sets),
      muscle: normalizeMuscleId(template?.primary_muscle_group) || null,
    }));
    return {
      index,
      label: dayLabel(day, index),
      routineId: day.routineId ?? null,
      title: routine ? String(routine.title || 'Untitled routine') : null,
      missing: !routine,
      kept: false,
      sets: sum(entries.map(({ sets }) => sets)),
      exercises: entries,
    };
  });
  const cycleWeeks = Math.max(1, Math.ceil(days.length / 7));
  // Labels are left out: renaming a day must not discard a finished program's plan.
  const identity = [programDays.map((day) => day.routineId ?? null), program?.start_date ?? null, program?.duration_weeks ?? null];
  return {
    key: createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 16),
    capturedAt: validNow(now).toISOString(),
    cycleWeeks,
    sessionsPerWeek: round(days.length / cycleWeeks, 1),
    days,
  };
}

/* ---------- Sessions ---------- */

// One entry per resistance exercise with at least one working set; repeats of
// the same exercise in a session are merged.
function sessionExercises(workout, templates) {
  const exercises = new Map();
  for (const exercise of list(workout.exercises)) {
    const template = templates.get(String(exercise.exercise_template_id));
    const sets = isResistance(template) ? workingSets(exercise) : [];
    if (!sets.length) continue;
    const id = templateId(exercise);
    const entry = exercises.get(id) ?? { id, title: exercise.title, template, muscle: normalizeMuscleId(template?.primary_muscle_group), sets: [] };
    entry.sets.push(...sets);
    exercises.set(id, entry);
  }
  return [...exercises.values()];
}

function readSessions(workouts, templates, now) {
  return list(workouts)
    .map((workout) => ({ workout, startedAt: workoutDate(workout) }))
    .filter(({ startedAt }) => startedAt && startedAt <= now && localDateKey(startedAt))
    .sort((a, b) => a.startedAt - b.startedAt || String(a.workout.id).localeCompare(String(b.workout.id)))
    .map(({ workout }) => {
      const date = localDateKey(workoutDate(workout));
      const exercises = sessionExercises(workout, templates);
      return {
        id: workout.id, routineId: workout.routine_id, workout, date, day: dayNumber(date), exercises,
        sets: sum(exercises.map(({ sets }) => sets.length)),
        minutes: durationMinutes(workout),
        volumeKg: workoutVolume({ exercises: list(workout.exercises).map((exercise) => ({ ...exercise, sets: list(exercise.sets) })) }, templates),
      };
    });
}

function buildPeriod(program, sessions, now) {
  const timeline = programTimeline(program, now);
  const today = dayNumber(localDateKey(now));
  if (timeline.status !== 'unscheduled') {
    const start = dayNumber(timeline.startDate);
    const end = dayNumber(timeline.endDate);
    const finishedWeeks = timeline.status === 'completed' ? timeline.durationWeeks : Math.max(0, (timeline.currentWeek ?? 1) - 1);
    return {
      scheduled: true, status: timeline.status, start, today,
      // A finished program is read as it stood on its last day, so its result
      // no longer changes as time passes.
      last: Math.min(today, end),
      weekCount: timeline.durationWeeks, currentWeek: timeline.currentWeek, finishedWeeks,
      payload: {
        startDate: timeline.startDate, endDate: timeline.endDate, durationWeeks: timeline.durationWeeks, currentWeek: timeline.currentWeek,
        finishedWeeks, elapsedDays: timeline.elapsedDays, totalDays: timeline.totalDays,
      },
    };
  }
  const start = sessions[0]?.day ?? null;
  const elapsedDays = start === null ? 0 : today - start + 1;
  const weekCount = Math.ceil(elapsedDays / 7);
  const finishedWeeks = Math.max(0, weekCount - 1);
  return {
    scheduled: false, status: 'unscheduled', start, today, last: today, weekCount, currentWeek: weekCount || null, finishedWeeks,
    payload: {
      startDate: start === null ? null : dayKey(start), endDate: null, durationWeeks: null, currentWeek: weekCount || null,
      finishedWeeks, elapsedDays, totalDays: null,
    },
  };
}

/* ---------- Attendance ---------- */

// Places sessions on program days and works out what each day of the grid shows.
// Days are fixed to a cycle (one pass through the program), not to a week, so in
// a two-week cycle an undone day shows up only in the cycle's last week.
function buildAttendance(plan, sessions, period) {
  const { cycleWeeks, days } = plan;
  const weekOf = (session) => Math.floor((session.day - period.start) / 7) + 1;
  const plannedThrough = (week) => Math.ceil((week * days.length) / cycleWeeks - EPSILON);
  const weeks = Array.from({ length: period.weekCount }, (_, index) => {
    const week = index + 1;
    const state = week <= period.finishedWeeks ? 'finished' : week === period.currentWeek ? 'current' : 'upcoming';
    const inCycle = index % cycleWeeks;
    return {
      week,
      startDate: dayKey(period.start + index * 7),
      endDate: dayKey(period.start + index * 7 + 6),
      state,
      sessions: 0,
      planned: period.scheduled ? plannedThrough(inCycle + 1) - plannedThrough(inCycle) : null,
      sets: 0,
      setsPlanned: period.scheduled ? round((sum(days.map(({ sets }) => sets))) / cycleWeeks) : null,
      volumeKg: 0,
      minutes: 0,
      days: days.map((day) => ({ dayIndex: day.index, state: 'none', extra: 0, workoutIds: [], date: null, sets: 0, setsPlanned: day.sets })),
    };
  });
  const perDay = days.map(() => ({ done: 0, due: 0, closed: 0, missed: 0, minutes: [] }));
  let done = 0;
  let due = 0;
  let extraSessions = 0;
  let shortSessions = 0;
  let running = null;

  for (let first = 0; first < weeks.length; first += cycleWeeks) {
    const cycle = weeks.slice(first, first + cycleWeeks);
    const taken = new Set();
    for (const session of sessions) {
      session.week = weekOf(session);
      const week = weeks[session.week - 1];
      if (!cycle.includes(week)) continue;
      const matching = days.filter((day) => day.routineId === session.routineId);
      const free = matching.find((day) => !taken.has(day.index));
      const day = free ?? matching.at(-1);
      week.sessions += 1;
      week.sets += session.sets;
      week.volumeKg += session.volumeKg;
      week.minutes += session.minutes;
      if (!day) continue;
      session.planDay = day;
      const cell = week.days[day.index];
      cell.workoutIds.push(session.id);
      if (session.minutes) perDay[day.index].minutes.push(session.minutes);
      if (!free) {
        cell.extra += 1;
        extraSessions += 1;
        continue;
      }
      taken.add(day.index);
      const isShort = session.sets < day.sets * SHORT_SESSION_SHARE - EPSILON;
      if (isShort) shortSessions += 1;
      Object.assign(cell, { state: isShort ? 'short' : 'done', date: session.date, sets: session.sets });
      perDay[day.index].done += 1;
      perDay[day.index].due += 1;
      done += 1;
      due += 1;
    }
    if (!period.scheduled) continue;
    // A block with an odd number of weeks ends in half a cycle, which only asks
    // for half of the days.
    const missing = days.filter((day) => !taken.has(day.index)).slice(0, Math.max(0, plannedThrough(cycle.length) - taken.size));
    const closing = cycle.at(-1);
    if (cycle.some(({ state }) => state === 'current')) running = {
      left: Math.max(0, plannedThrough(cycle.length) - taken.size), weeks: cycle.length, from: cycle[0].week, to: closing.week,
    };
    if (closing.state === 'finished') for (const index of taken) perDay[index].closed += 1;
    for (const day of missing) {
      const cell = closing.days[day.index];
      cell.state = { finished: 'missed', current: 'open', upcoming: 'upcoming' }[closing.state];
      if (cell.state === 'missed') {
        perDay[day.index].due += 1;
        perDay[day.index].closed += 1;
        perDay[day.index].missed += 1;
        due += 1;
      }
    }
  }
  for (const week of weeks) week.volumeKg = round(week.volumeKg);

  return {
    weeks, done, extraSessions, shortSessions,
    due: period.scheduled ? due : null,
    planned: period.scheduled ? sum(weeks.map(({ planned }) => planned)) : null,
    running,
    missedByDay: days.map(({ index, label }) => ({ label, missed: perDay[index].missed, closed: perDay[index].closed })),
    days: days.map((day) => ({
      dayIndex: day.index, label: day.label, routineId: day.routineId, title: day.title,
      done: perDay[day.index].done,
      due: period.scheduled ? perDay[day.index].due : null,
      medianMinutes: round(median(perDay[day.index].minutes)),
    })),
  };
}

function buildGaps(weeks, others) {
  const gaps = [];
  let open = null;
  for (const week of weeks.filter(({ state }) => state === 'finished')) {
    if (week.sessions) {
      open = null;
      continue;
    }
    const otherSessions = others.filter(({ date }) => date >= week.startDate && date <= week.endDate).length;
    if (open) Object.assign(open, { endDate: week.endDate, weeks: open.weeks + 1, otherSessions: open.otherSessions + otherSessions });
    else gaps.push(open = { startDate: week.startDate, endDate: week.endDate, weeks: 1, otherSessions });
  }
  return gaps;
}

// Sessions per finished week. Repeats do not stand in for another planned day,
// so a scheduled program counts only the planned ones. Without dates nothing is
// planned for a week, and every session counts.
function weeklyCounts(weeks, period) {
  return weeks.filter(({ state }) => state === 'finished').map((week) => (period.scheduled
    ? week.days.filter(({ state }) => state === 'done' || state === 'short').length : week.sessions));
}

function buildPace(counts) {
  if (counts.length < 4) return null;
  const half = Math.floor(counts.length / 2);
  const average = (values) => sum(values) / values.length;
  return { firstHalf: average(counts.slice(0, half)), secondHalf: average(counts.slice(half)) };
}

/* ---------- Planned against performed ---------- */

function buildAdherence(sessions) {
  const byExercise = new Map();
  const halves = { sessions: 0, early: { opportunities: 0, skipped: 0 }, late: { opportunities: 0, skipped: 0 } };
  for (const session of sessions) {
    const planned = session.planDay?.exercises ?? [];
    const plannedIds = new Set(planned.map(({ templateId: id }) => id));
    const performedIds = new Set(session.exercises.map(({ id }) => id));
    if (planned.length > 1) halves.sessions += 1;
    const spare = session.exercises.filter(({ id }) => !plannedIds.has(id));
    for (const exercise of planned) {
      let outcome = 'performed';
      if (!performedIds.has(exercise.templateId)) {
        const swap = exercise.muscle ? spare.findIndex(({ muscle }) => muscle === exercise.muscle) : -1;
        if (swap >= 0) spare.splice(swap, 1);
        outcome = swap >= 0 ? 'swapped' : 'skipped';
      }
      const counts = byExercise.get(exercise.templateId) ?? { opportunities: 0, performed: 0, swapped: 0, skipped: 0 };
      counts.opportunities += 1;
      counts[outcome] += 1;
      byExercise.set(exercise.templateId, counts);
      const half = halves[exercise.position < planned.length / 2 ? 'early' : 'late'];
      half.opportunities += 1;
      if (outcome === 'skipped') half.skipped += 1;
    }
  }
  return { byExercise, halves };
}

/* ---------- Exercises ---------- */

function buildExercises({ plan, sessions, archive, templates, adherence, period }) {
  const plannedById = new Map();
  for (const day of plan.days) for (const exercise of day.exercises) {
    if (!plannedById.has(exercise.templateId)) plannedById.set(exercise.templateId, exercise);
  }
  const collected = new Map([...plannedById.keys()].map((id) => [id, { exposures: [], title: null, range: null }]));
  for (const session of sessions) for (const exercise of session.exercises) {
    if (!collected.has(exercise.id)) collected.set(exercise.id, { exposures: [], title: null, range: null });
    const entry = collected.get(exercise.id);
    entry.exposures.push({ date: session.date, day: session.day, week: session.week, workoutId: session.id, sets: exercise.sets });
    entry.title = exercise.title || entry.title;
    // Two days can plan the same exercise with different ranges; the one the
    // latest session followed is the one its result is read against.
    entry.range = session.planDay?.exercises.find(({ templateId: id }) => id === exercise.id) ?? null;
  }
  const before = archive.filter(({ day }) => period.start !== null && day < period.start);
  const rows = [...collected].map(([id, { exposures, title, range }]) => {
    const template = templates.get(id);
    const planned = plannedById.get(id);
    const { repMin = null, repMax = null } = range ?? planned ?? {};
    const { kind, exposures: count, ...stats } = analyzeExercise({
      template, exposures, repMin, repMax, today: period.last,
      earlier: before.flatMap((session) => session.exercises.filter((exercise) => exercise.id === id).map(({ sets }) => ({ day: session.day, sets }))),
    });
    return {
      templateId: id,
      title: String(template?.title || title || planned?.title || 'Untitled exercise'),
      muscle: normalizeMuscleId(template?.primary_muscle_group) || planned?.muscle || null,
      equipment: template?.equipment ? String(template.equipment).toLowerCase() : null,
      kind,
      planned: Boolean(planned),
      adherence: planned ? adherence.get(id) ?? { opportunities: 0, performed: 0, swapped: 0, skipped: 0 } : null,
      exposures: count,
      ...stats,
      repMin, repMax,
      series: stats.series,
    };
  });
  const group = (row) => (JUDGED.has(row.verdict) ? 0 : row.exposures ? 1 : 2);
  return rows.sort((a, b) => group(a) - group(b) || (group(a) === 0 ? b.changePct - a.changePct : b.exposures - a.exposures));
}

/* ---------- Muscles ---------- */

// Fractional sets for a list of { templateId, sets }, through the same coverage
// counting the program page uses.
function muscleSets(exercises, exerciseTemplates) {
  const { muscles } = buildMuscleCoverage({
    routine: { exercises: exercises.map(({ id, sets }) => ({ exercise_template_id: id, sets: Array.from({ length: sets }, () => ({ type: 'normal' })) })) },
    exerciseTemplates,
  });
  return new Map(muscles.map(({ id, primarySets, secondarySets }) => [id, { direct: primarySets, total: primarySets + secondarySets / 2 }]));
}

function buildMuscles({ plan, sessions, period, templates }) {
  const known = [...templates.values()].map((template) => ({ ...template, id: String(template.id) }));
  const planned = muscleSets(plan.days.flatMap((day) => day.exercises.map(({ templateId: id, sets }) => ({ id, sets }))), known);
  const started = period.finishedWeeks + (period.currentWeek ? 1 : 0);
  const weekly = Array.from({ length: started }, (_, index) => muscleSets(
    sessions.filter(({ week }) => week === index + 1).flatMap(({ exercises }) => exercises.map(({ id, sets }) => ({ id, sets: sets.length }))),
    known,
  ));
  const average = (id, key) => (period.finishedWeeks
    ? sum(weekly.slice(0, period.finishedWeeks).map((week) => week.get(id)[key])) / period.finishedWeeks : null);
  // Compared before rounding, so 4.17 of 6 is not mistaken for 70%. One week is
  // too short a stretch to average.
  const share = (id) => average(id, 'direct') / (planned.get(id).direct / plan.cycleWeeks);
  const underPlan = new Set(period.scheduled && period.finishedWeeks >= 2
    ? MAPPED_MUSCLES.filter((id) => planned.get(id).direct / plan.cycleWeeks >= 4 && share(id) < 0.7 - EPSILON) : []);
  const muscles = MAPPED_MUSCLES.map((id) => ({
    id, label: muscleLabel(id),
    planned: round(planned.get(id).total / plan.cycleWeeks, 1),
    actual: round(average(id, 'total'), 1),
    plannedDirect: round(planned.get(id).direct / plan.cycleWeeks, 1),
    actualDirect: round(average(id, 'direct'), 1),
    weekly: weekly.map((week) => round(week.get(id).total, 1)),
  })).filter((muscle) => muscle.planned || muscle.weekly.some(Boolean))
    .sort((a, b) => b.planned - a.planned || (b.actual ?? 0) - (a.actual ?? 0));
  return { muscles, underPlan: muscles.filter(({ id }) => underPlan.has(id)).sort((a, b) => share(a.id) - share(b.id)) };
}

/* ---------- Recovery ---------- */

function readMetric(dailyMetrics, key) {
  const byDay = new Map();
  for (const entry of list(dailyMetrics?.[key])) {
    const day = dayNumber(entry.date);
    const value = finite(entry.value);
    if (day !== null && value !== null) byDay.set(day, value);
  }
  return [...byDay].map(([day, value]) => ({ day, value })).sort((a, b) => a.day - b.day);
}

function buildRecovery(dailyMetrics, period) {
  const elapsed = period.payload.elapsedDays;
  const windowDays = Math.min(RECENT_DAYS, Math.floor(elapsed / 2));
  if (!elapsed) return { windowDays, metrics: [], bodyWeight: null };
  const between = (points, from, to) => points.filter(({ day }) => day >= from && day <= to);
  const typical = (points, needed, decimals) => (points.length >= needed ? round(median(points.map(({ value }) => value)), decimals) : null);
  // Under a week a median is a couple of nights, not a level.
  const needed = windowDays >= 7 ? windowDays / 2 : Infinity;
  const metrics = RECOVERY_METRICS.map(({ key, label, unit, decimals }) => {
    const points = readMetric(dailyMetrics, key);
    return {
      key, label, unit,
      before: typical(between(points, period.start - RECENT_DAYS, period.start - 1), 10, decimals),
      start: typical(between(points, period.start, period.start + windowDays - 1), needed, decimals),
      end: typical(between(points, period.last - windowDays + 1, period.last), needed, decimals),
      days: between(points, period.start, period.last).length,
    };
  }).filter(({ days, before }) => days || before !== null);
  const weights = between(readMetric(dailyMetrics, 'weight_kg'), period.start, period.last);
  const size = Math.min(3, Math.floor(weights.length / 2));
  const bodyWeight = weights.length < 4 ? null : {
    startKg: typical(weights.slice(0, size), 1, 1),
    endKg: typical(weights.slice(-size), 1, 1),
    startDate: dayKey(weights[0].day),
    endDate: dayKey(weights.at(-1).day),
    readings: weights.length,
  };
  return { windowDays, metrics, bodyWeight };
}

/* ---------- Text ---------- */

const plural = (count, word, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;
const signed = (value) => `${round(value) > 0 ? '+' : round(value) < 0 ? '−' : ''}${Math.abs(round(value))}%`;
const joined = (items) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);
const named = (items, describe, limit = 3) => {
  const shown = items.slice(0, limit).map(describe);
  return items.length > limit ? `${shown.join(', ')} and ${items.length - limit} more` : joined(shown);
};
const capitalized = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const COMPARED = 'This compares the first three sessions with the last three.';
function longDate(key) {
  const [year, month, day] = key.split('-').map(Number);
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

function buildVerdict({ period, attendance, totals, plan, exercises }) {
  const { lifts, liftsJudged } = totals;
  const running = period.status !== 'completed';
  if (!plan.days.length) return { headline: 'This program has no days yet.', detail: 'Add routines to it to see an analysis here.' };
  if (period.status === 'upcoming') return {
    headline: `This program starts on ${longDate(period.payload.startDate)}.`,
    detail: `It plans ${plural(totals.sessionsPlanned, 'session')} over ${plural(period.weekCount, 'week')}. Results appear after the first session.`,
  };
  if (!totals.sessions) return running
    ? { headline: 'No sessions logged for this program so far.', detail: 'Results appear after the first session with one of its routines.' }
    : { headline: 'No sessions were logged for this program.', detail: `It planned ${plural(totals.sessionsPlanned, 'session')} over ${plural(period.weekCount, 'week')}.` };

  const improved = liftsJudged === 1 ? `the one exercise that can be judged has ${lifts.progressed ? '' : 'not '}improved`
    : `${lifts.progressed === liftsJudged ? 'all' : `${lifts.progressed || 'none'} of the`} ${liftsJudged} exercises that can be judged ${lifts.progressed === 1 ? 'has' : 'have'} improved`;
  const attended = !period.scheduled || !attendance.due ? plural(totals.sessions, 'session')
    : `${attendance.done} of ${running ? `${plural(attendance.due, 'session')} due` : plural(attendance.due, 'planned session')}`;
  const headline = `${running ? 'So far you have done' : 'You did'} ${attended}${liftsJudged ? `, and ${improved}` : ''}.`;
  const rest = [
    lifts.held && `${lifts.held} held steady`,
    lifts.regressed && `${lifts.regressed} went down`,
    lifts.noisy && `${lifts.noisy} varied too much to call`,
  ].filter(Boolean);
  const unjudged = lifts.too_few + lifts.not_comparable;
  const reason = !lifts.not_comparable ? 'done too few times to judge'
    : lifts.too_few ? 'done too few times, or on different machines, to judge' : 'done on what look like different machines, so the weights cannot be compared';
  const otherKind = exercises.filter(({ verdict, kind }) => verdict === 'not_scored' && kind === 'other').length;
  const unscorable = lifts.not_scored - otherKind;
  const nothingJudged = !exercises.length ? `${plan.days.some(({ missing }) => missing) ? 'No strength exercises were found' : 'This program has no strength exercises'}, so no progress is scored. Conditioning and mobility work is not judged here.`
    : lifts.not_scored === exercises.length ? 'None of its exercises can be scored. They are of a kind that is not scored, or had too few sets that count: sets above 20 reps and drop sets are left out.'
      : `No exercise can be judged ${running ? 'yet' : 'here'}. That takes ${EXPOSURES_NEEDED} comparable sessions of the same exercise.`;
  const detail = [
    liftsJudged > 1 && rest.length ? `${lifts.progressed ? 'Of the others, ' : ''}${joined(rest)}.` : '',
    liftsJudged ? '' : nothingJudged,
    liftsJudged && unjudged ? `${unjudged} more ${unjudged === 1 ? 'was' : 'were'} ${reason}.` : '',
    liftsJudged && otherKind ? `${otherKind} more ${otherKind === 1 ? 'is' : 'are'} of a kind that is not scored.` : '',
    liftsJudged && unscorable ? `${unscorable} more had too few sets that can be scored: sets above 20 reps and drop sets are left out.` : '',
    totals.medianChangePct !== null ? `The typical change in exercises done with weights is ${signed(totals.medianChangePct)}, counting weight and reps together.` : '',
  ].filter(Boolean).join(' ');
  return { headline, detail };
}

function shortSessions(attendance, withPlan) {
  const { shortSessions: count, done: sessions } = attendance;
  if (sessions < 4 || count * 4 < sessions) return null;
  const half = Math.floor(withPlan.length / 2);
  const share = (part) => (sum(part.map(({ sets }) => sets)) / sum(part.map(({ planDay }) => planDay.sets))) * 100;
  const [first, second] = [share(withPlan.slice(0, half)), share(withPlan.slice(half))];
  return { count, sessions, fell: first - second >= 10 - EPSILON, firstPct: round(first), secondPct: round(second) };
}

// Everything the findings and the considerations both need to agree on.
function collectEvidence({ attendance, exercises, underPlan, halves, withPlan, period }) {
  const of = (verdict) => exercises.filter((exercise) => exercise.verdict === verdict);
  // Finished weeks only: a session already done this week is not a lead.
  const missRate = ({ missed, closed }) => missed / closed;
  const ranked = attendance.missedByDay.filter(({ closed }) => closed).sort((a, b) => missRate(a) - missRate(b) || a.missed - b.missed);
  const [most, runnerUp, least] = [ranked[0], ranked.at(-2), ranked.at(-1)];
  const behind = ranked.length > 1 && least.missed - most.missed >= 2 && missRate(least) - missRate(most) >= 0.2 - EPSILON
    && missRate(least) > missRate(runnerUp) + EPSILON;
  const lateShare = halves.late.opportunities ? halves.late.skipped / halves.late.opportunities : 0;
  const earlyShare = halves.early.opportunities ? halves.early.skipped / halves.early.opportunities : 0;
  const recently = dayKey(period.last - RECENT_DAYS + 1);
  return {
    progressed: of('progressed'),
    regressed: of('regressed'),
    notComparable: of('not_comparable'),
    tooFew: of('too_few'),
    stalled: exercises.filter(({ stalled }) => stalled).sort((a, b) => b.sessionsSinceBest - a.sessionsSinceBest),
    newBests: exercises.filter(({ newBest }) => newBest),
    enoughDue: attendance.due >= 6,
    strong: attendance.due >= 6 && attendance.done * 10 >= attendance.due * 9,
    low: attendance.due >= 6 && attendance.done * 10 < attendance.due * 8,
    dayBehind: behind ? { most, least } : null,
    late: halves.sessions >= 4 && lateShare >= 0.3 - EPSILON && lateShare >= 2 * earlyShare - EPSILON ? { lateShare, earlyShare } : null,
    short: shortSessions(attendance, withPlan),
    skipped: exercises.filter(({ adherence }) => adherence?.opportunities >= 4 && adherence.skipped * 2 >= adherence.opportunities)
      .sort((a, b) => b.adherence.skipped / b.adherence.opportunities - a.adherence.skipped / a.adherence.opportunities || b.adherence.skipped - a.adherence.skipped),
    underPlan,
    recent: exercises.filter(({ planned, kind, last }) => planned && (kind === 'load' || kind === 'reps') && last?.date >= recently),
  };
}

function buildFindings({ evidence, attendance, totals, gaps, pace, period, halves }) {
  const { progressed, regressed, stalled, newBests, notComparable, skipped, underPlan, dayBehind, late, short, tooFew } = evidence;
  const running = period.status !== 'completed';
  const have = running ? 'have been' : 'were';
  const change = ({ title, changePct }) => `${title} ${signed(changePct)}`;
  const findings = [];
  const add = (tone, code, title, detail) => findings.push({ code, tone, title, detail });

  if (progressed.length) add('good', 'lifts_progressed', `${plural(progressed.length, 'exercise')} improved`,
    `${progressed.length > 3 ? 'The largest gains: ' : ''}${named(progressed.slice(0, 3), change)}. ${COMPARED}`);
  if (newBests.length) add('good', 'new_bests', `${plural(newBests.length, 'new best', 'new bests')}`,
    `${named(newBests, ({ title }) => title)} beat everything you logged before this program.`);
  if (evidence.strong) add('good', 'attendance_strong', 'You kept to the schedule',
    `${attendance.done} of ${attendance.due} planned sessions ${have} done (${totals.attendancePct}%).`);

  // First, so the limit on watch findings can never hide it.
  if (regressed.length) add('watch', 'lifts_regressed', `${plural(regressed.length, 'exercise')} went down`,
    `${named([...regressed].reverse(), change)}. ${COMPARED}`);
  if (evidence.low) add('watch', 'attendance_low', 'Fewer sessions than planned',
    `${attendance.done} of ${attendance.due} planned sessions ${have} done (${totals.attendancePct}%).`);
  if (short) add('watch', 'sessions_short', `${short.count} of ${short.sessions} sessions were short`,
    `A session is short with less than 70% of its planned sets. ${short.fell
      ? `You did ${short.firstPct}% of the planned sets in the first half of your sessions and ${short.secondPct}% in the second${running ? ' so far' : ''}.`
      : `Overall you ${running ? 'have done' : 'did'} ${totals.setCompletionPct}% of the planned sets in the sessions you logged.`}`);
  if (late) add('watch', 'late_exercises_dropped', 'Exercises late in a session were skipped more',
    `In the second half of a session, ${halves.late.skipped} of ${plural(halves.late.opportunities, 'planned exercise')} were skipped (${round(late.lateShare * 100)}%). In the first half it was ${halves.early.skipped} of ${halves.early.opportunities} (${round(late.earlyShare * 100)}%).`);
  if (skipped.length) add('watch', 'exercises_skipped', `${plural(skipped.length, 'exercise')} often skipped`,
    `Skipped when planned: ${named(skipped, ({ title, adherence }) => `${title} ${adherence.skipped} of ${adherence.opportunities} times`)}.`);
  if (dayBehind) add('watch', 'day_missed_most', `${dayBehind.least.label} ${running ? 'has been' : 'was'} missed most`,
    `It was missed ${dayBehind.least.missed} of ${plural(dayBehind.least.closed, 'time')}${running ? ' in finished weeks' : ''}. ${dayBehind.most.label} was ${dayBehind.most.missed ? `missed ${dayBehind.most.missed} of ${dayBehind.most.closed}` : 'never missed'}.`);
  if (stalled.length) add('watch', 'lifts_stalled', `${plural(stalled.length, 'exercise')} without a new best lately`,
    `${named(stalled, ({ title, sessionsSinceBest }) => `${title} has no new best in ${sessionsSinceBest} sessions`)}.`);
  if (gaps.length) {
    const longest = gaps.reduce((best, gap) => (gap.weeks > best.weeks ? gap : best));
    const total = sum(gaps.map(({ weeks }) => weeks));
    const others = sum(gaps.map(({ otherSessions }) => otherSessions));
    add('watch', 'training_gap', `${plural(total, 'week')} without a program session`,
      `${gaps.length > 1 ? `The longest break was ${plural(longest.weeks, 'week')}, starting on ${longDate(longest.startDate)}.` : `The break started on ${longDate(longest.startDate)}.`}${others
        ? ` You logged ${plural(others, 'other session')} in ${total === 1 ? 'that week' : 'those weeks'}.` : ''}`);
  }
  if (pace && pace.firstHalf - pace.secondHalf >= 0.5 - EPSILON) add('watch', 'pace_slipped', period.scheduled ? 'You did fewer planned sessions in the second half' : 'You trained less often in the second half',
    `You did ${round(pace.firstHalf, 1)} ${period.scheduled ? 'planned sessions' : 'sessions'} a week in the first half and ${round(pace.secondHalf, 1)} in the second${running ? ' so far' : ''}.`);
  if (underPlan.length) add('watch', 'muscle_under_plan', `${underPlan.length === 1 ? underPlan[0].label : `${underPlan.length} muscles`} got fewer sets than planned`,
    `Sets a week, counting exercises aimed at the muscle: ${named(underPlan, ({ label, actualDirect, plannedDirect }) => `${label.toLowerCase()} ${actualDirect} of ${plannedDirect}`)}.`);

  if (period.status === 'active' && !totals.liftsJudged && tooFew.length) add('info', 'too_early', 'Too early to judge progress',
    `An exercise needs ${EXPOSURES_NEEDED} sessions before a change can be told from normal variation.`);
  if (period.status === 'active' && attendance.running) {
    const { left, weeks, from, to } = attendance.running;
    const span = weeks > 1 ? `this ${weeks}-week cycle` : 'this week';
    add('info', 'week_open', left ? `${plural(left, 'session')} left ${weeks > 1 ? 'in ' : ''}${span}` : `${capitalized(span)} is done`,
      left ? weeks > 1 ? `The cycle runs through week ${to}. Nothing in it counts as missed until then.` : 'Sessions still open this week are not counted as missed.'
        : `All sessions planned for ${weeks > 1 ? `weeks ${from} to ${to}` : `week ${to}`} are done.`);
  }
  if (notComparable.length) add('info', 'loads_not_comparable', `${plural(notComparable.length, 'exercise')} could not be compared`,
    `The weights for ${named(notComparable, ({ title }) => title)} jumped up and down in a way that suggests different machines.`);

  const counts = { good: 0, watch: 0, info: 0 };
  return findings.filter(({ tone }) => (counts[tone] += 1) <= FINDING_LIMITS[tone]);
}

function buildNext({ evidence, attendance, totals, plan, period }) {
  const considerations = [];
  const add = (code, title, detail) => considerations.push({ code, title, detail });
  const kept = Math.max(1, Math.round(totals.sessionsPerWeek ?? 0));
  if (evidence.low && totals.sessionsPerWeek && plan.sessionsPerWeek > 1 && totals.sessionsPerWeek < plan.sessionsPerWeek) add('frequency',
    kept < plan.sessionsPerWeek ? `Consider planning ${plural(kept, 'session')} a week` : 'Consider planning fewer sessions',
    `You averaged ${totals.sessionsPerWeek} of ${plan.sessionsPerWeek} planned sessions a week.`);
  if (evidence.late) add('order', 'Consider shorter sessions, or a different order',
    `Exercises late in a session were skipped ${round(evidence.late.lateShare * 100)}% of the time, against ${round(evidence.late.earlyShare * 100)}% for the early ones. The ones that matter most to you could come first.`);
  if (evidence.skipped.length) add('dropped_exercises', 'Consider replacing or dropping exercises you often skip',
    `${named(evidence.skipped, ({ title }) => title)} ${evidence.skipped.length === 1 ? 'was' : 'were'} skipped in at least half of the sessions that planned ${evidence.skipped.length === 1 ? 'it' : 'them'}.`);
  if (evidence.stalled.length) add('stalled_lifts', 'Consider a change where new bests have stopped',
    `${named(evidence.stalled, ({ title, sessionsSinceBest }) => `${title} (${sessionsSinceBest} sessions)`)}. A different rep range, number of sets or variation is an option.`);
  const ready = evidence.recent.filter(({ kind, last }) => kind === 'load' && last.range === 'top');
  if (ready.length) add('ready_to_load', 'Consider adding weight',
    `Every set at the heaviest weight reached the top of the planned rep range in the last session of ${named(ready, ({ title }) => title, 5)}.`);
  if (evidence.notComparable.length) add('machine_logging', 'Consider logging different machines as different exercises',
    `${named(evidence.notComparable, ({ title }) => title)} could not be judged because the weights look like they come from different machines.`);
  return {
    sessionsPerWeek: totals.sessionsPerWeek,
    carryOver: evidence.recent.map(({ templateId: id, title, last, repMin, repMax }) => ({
      templateId: id, title, loadKg: last.loadKg, reps: last.reps.length ? Math.floor(median(last.reps)) : null, sets: last.sets, repMin, repMax, range: last.range,
    })),
    considerations: period.status === 'upcoming' ? [] : considerations,
  };
}

function buildAssumptions({ plan, period, exercises, attendance }) {
  const missing = plan.days.filter((day) => day.missing).length;
  const kept = plan.days.filter((day) => day.kept).length;
  const unknown = exercises.filter(({ muscle }) => !muscle).length;
  const cycle = plan.cycleWeeks === 1 ? 'once a week' : `once every ${plan.cycleWeeks} weeks`;
  return [
    period.scheduled ? plan.days.length && `Each program day is expected ${cycle}, because Corpus does not store how often you plan to train.`
      : 'This program has no dates, so it covers every session with one of its routines and nothing counts as missed.',
    `Planned sets and exercises come from the routines as saved on ${longDate(localDateKey(validNow(plan.capturedAt)))}. If a routine changed along the way, older sessions are still compared with this version.`,
    exercises.some(({ exposures }) => exposures) && 'Progress compares the first three sessions of an exercise with the last three, using the best set in each. Weight and reps count together.',
    exercises.some(({ equipment, kind }) => equipment === 'machine' && kind === 'load') && 'A large jump in weight on a machine or cable is read as a change of machine.',
    attendance.shortSessions > 0 && 'A session counts as short when it has less than 70% of the planned sets.',
    kept > 0 && `${plural(kept, 'program day')} ${kept === 1 ? 'uses a routine that is' : 'use routines that are'} no longer saved. ${kept === 1 ? 'Its' : 'Their'} planned sets are the last ones Corpus saw.`,
    missing > 0 && `${plural(missing, 'program day')} ${missing === 1 ? 'has' : 'have'} no saved routine, so ${missing === 1 ? 'its' : 'their'} planned sets are unknown.`,
    unknown > 0 && `${plural(unknown, 'exercise')} ${unknown === 1 ? 'has' : 'have'} no muscle information and ${unknown === 1 ? 'is' : 'are'} left out of the muscle totals.`,
  ].filter(Boolean);
}

/* ---------- Assembly ---------- */

export function analyzeProgram({ program, plan: givenPlan, workouts, exerciseTemplates, dailyMetrics, now }) {
  const at = validNow(now);
  const programDays = list(program?.days);
  const savedPlan = givenPlan ?? buildPlan(program, [], exerciseTemplates, at);
  // A stored plan can predate a renamed day; the page shows today's names.
  const plan = { ...savedPlan, days: savedPlan.days.map((day, index) => (programDays[index] ? { ...day, label: dayLabel(programDays[index], index) } : day)) };
  const templates = templateMap(list(exerciseTemplates));
  const archive = readSessions(workouts, templates, at);
  const routineIds = new Set(programDays.map(({ routineId }) => routineId).filter(Boolean));
  const scheduled = programTimeline(program, at).status !== 'unscheduled';
  const sessions = archive.filter(({ workout, routineId }) => (scheduled ? matchingPrograms(workout, [program]).length > 0 : routineIds.has(routineId)));
  const period = buildPeriod(program, sessions, at);

  const attendance = buildAttendance(plan, sessions, period);
  const { weeks } = attendance;
  const { byExercise, halves } = buildAdherence(sessions);
  const exercises = buildExercises({ plan, sessions, archive, templates, adherence: byExercise, period });
  const { muscles, underPlan } = buildMuscles({ plan, sessions, period, templates });
  const matched = new Set(sessions);
  const others = period.start === null ? [] : archive.filter((session) => !matched.has(session) && session.day >= period.start && session.day <= period.last);
  const gaps = buildGaps(weeks, others);
  const perWeek = weeklyCounts(weeks, period);
  const pace = buildPace(perWeek);

  const withPlan = sessions.filter(({ planDay }) => planDay?.sets);
  const setsPlannedInSessions = sum(withPlan.map(({ planDay }) => planDay.sets));
  const judged = exercises.filter(({ verdict }) => JUDGED.has(verdict));
  const loadChanges = judged.filter(({ kind }) => kind === 'load').map(({ changePct }) => changePct);
  const totals = {
    sessions: sessions.length,
    extraSessions: attendance.extraSessions,
    sessionsDue: attendance.due,
    sessionsPlanned: attendance.planned,
    attendancePct: attendance.due ? round(Math.min(100, (attendance.done / attendance.due) * 100)) : null,
    sessionsPerWeek: perWeek.length ? round(sum(perWeek) / perWeek.length, 1) : null,
    sets: sum(sessions.map(({ sets }) => sets)),
    setsPlannedInSessions,
    setCompletionPct: setsPlannedInSessions ? round((sum(withPlan.map(({ sets }) => sets)) / setsPlannedInSessions) * 100) : null,
    shortSessions: attendance.shortSessions,
    minutes: sum(sessions.map(({ minutes }) => minutes)),
    medianMinutes: round(median(sessions.map(({ minutes }) => minutes).filter(Boolean))),
    volumeKg: round(sum(sessions.map(({ volumeKg }) => volumeKg))),
    otherSessions: others.length,
    lifts: Object.fromEntries(VERDICTS.map((verdict) => [verdict, exercises.filter((exercise) => exercise.verdict === verdict).length])),
    liftsJudged: judged.length,
    medianChangePct: loadChanges.length >= 3 ? round(median(loadChanges), 1) : null,
    newBests: exercises.filter(({ newBest }) => newBest).length,
  };

  const evidence = collectEvidence({ attendance, exercises, underPlan, halves, withPlan, period });
  return {
    version: ANALYSIS_VERSION,
    programId: program?.id ?? null,
    title: String(program?.title || 'Untitled program'),
    status: period.status,
    basis: period.scheduled ? 'scheduled' : 'unscheduled',
    asOf: dayKey(period.status === 'completed' ? period.last : period.today),
    period: period.payload,
    plan,
    verdict: buildVerdict({ period, attendance, totals, plan, exercises }),
    totals,
    weeks,
    days: attendance.days,
    exercises,
    muscles,
    recovery: buildRecovery(dailyMetrics, period),
    gaps,
    pace: pace && { firstHalf: round(pace.firstHalf, 1), secondHalf: round(pace.secondHalf, 1) },
    findings: buildFindings({ evidence, attendance, totals, gaps, pace, period, halves }),
    next: buildNext({ evidence, attendance, totals, plan, period }),
    assumptions: buildAssumptions({ plan, period, exercises, attendance }),
  };
}
