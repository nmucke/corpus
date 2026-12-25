import { readFile } from 'node:fs/promises';
import { entityHash as canonicalEntityHash } from './proposals.js';
import { filterByPeriod, isExternalLoadExercise, isWorkingSet, setVolume, templateMap, weeklySeries } from '../public/analytics.js';
import { buildMuscleCoverage } from '../public/muscle-coverage.js';
import { SOURCE_KIND_KEYS, SOURCE_STATUS_KEYS, TOPIC_KEYS } from '../public/knowledge-catalog.js';
import { summaryPreview } from '../public/knowledge-filters.js';

const MAX_RESULT_BYTES = 12 * 1024;
const MAX_NOTE_LENGTH = 400;
const MAX_SUMMARY_PREVIEW = 300;
const KNOWLEDGE_SECTIONS = ['summary', 'notes', 'content'];
const KNOWLEDGE_STATUSES = ['', ...SOURCE_STATUS_KEYS, 'all'];
const ANALYSIS_SECTIONS = ['overview', 'weeks', 'exercises', 'muscles', 'next', 'recovery'];
// Short enough to answer whole. `recovery` is a section of its own because it is
// the only health data any assistant tool returns: it is never part of another answer.
const UNPAGED_ANALYSIS_SECTIONS = ['overview', 'recovery'];
// Said once per answer rather than on every row.
const ANALYSIS_UNITS = 'Loads are kg, percentages are percent, dates are local YYYY-MM-DD. Fields without a value are omitted.';
const ANALYSIS_NOTES = {
  overview: 'attendancePct counts only sessions that were due. An unfinished week never counts as missed. Findings are fixed rules, not advice.',
  weeks: 'Week days follow the order of the days list: done, short (under 70% of planned sets), missed, open (still possible this week), upcoming, none.',
  exercises: 'changePct is the last three sessions against the first three, and marginPct is how much the lift normally varies: a change inside it is noise. start, end and best are the best set by estimated 1RM (Epley), and last is the heaviest load of the most recent session, with the reps and number of sets done at that load, not all its working sets. Adherence counts sessions of the exercise\'s own routine.',
  muscles: 'Average working sets per finished week. planned and actual count secondary muscles as half a set, the Direct values count primary muscles only.',
  next: 'carryOver is the heaviest load of each exercise\'s most recent session, for exercises done in the last four program weeks: reps is the median and sets the number of sets done at that load, so lighter sets are not counted. range places those reps against the planned range. Considerations are options from one block, not conclusions.',
  recovery: 'Medians over the 28 days before the program and over its first and last windowDays. This is context and does not show that one thing caused another.',
};
// A bridge line and the assistant envelope both cap at 256 KB, so stored text
// arriving through a tool has to stay well under that; longer text is pasted
// into Corpus instead.
const KNOWLEDGE_TEXT_MAX = 120_000;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const WORKFLOW_FILES = Object.freeze({
  'corpus-analyze-training': new URL('../assistant/.agents/skills/corpus-analyze-training/SKILL.md', import.meta.url),
  'corpus-design-routine': new URL('../assistant/.agents/skills/corpus-design-routine/SKILL.md', import.meta.url),
  'corpus-design-program': new URL('../assistant/.agents/skills/corpus-design-program/SKILL.md', import.meta.url),
  'corpus-revise-proposal': new URL('../assistant/.agents/skills/corpus-revise-proposal/SKILL.md', import.meta.url),
  'corpus-annotate-knowledge': new URL('../assistant/.agents/skills/corpus-annotate-knowledge/SKILL.md', import.meta.url),
});

export class AssistantToolError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'AssistantToolError';
    this.code = code;
    this.status = status;
  }
}

/** Hash the representation exposed to an assistant, never a private database row. */
export function entityHash(entity) {
  return canonicalEntityHash(entity);
}

function object(value, label = 'Arguments') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AssistantToolError('validation', `${label} must be an object.`);
  return value;
}
function only(value, keys, label = 'Arguments') {
  object(value, label);
  if (Object.keys(value).some((key) => !keys.includes(key))) throw new AssistantToolError('validation', `${label} contains an unsupported field.`);
}
function text(value, label, { required = false, max = 160 } = {}) {
  if (value == null && !required) return null;
  if (typeof value !== 'string') throw new AssistantToolError('validation', `${label} must be text.`);
  const result = value.trim();
  if (required && !result) throw new AssistantToolError('validation', `${label} is required.`);
  if (result.length > max) throw new AssistantToolError('validation', `${label} is too long.`);
  return result;
}
function integer(value, label, { min = 0, max = Number.MAX_SAFE_INTEGER, fallback } = {}) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw new AssistantToolError('validation', `${label} must be an integer from ${min} to ${max}.`);
  return value;
}
function choice(value, label, values) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !values.includes(value)) throw new AssistantToolError('validation', `${label} is invalid.`);
  return value;
}
function boundedPage(args, { limit = 10, maximum = 20 } = {}) {
  return { offset: integer(args.offset, 'offset', { fallback: 0 }), limit: integer(args.limit, 'limit', { min: 1, max: maximum, fallback: limit }) };
}
function matching(value, query) { return !query || String(value ?? '').toLocaleLowerCase().includes(query.toLocaleLowerCase()); }
function page(items, offset, limit) {
  const selected = items.slice(offset, offset + limit);
  return { items: selected, page: { offset, limit, total: items.length, nextOffset: offset + selected.length < items.length ? offset + selected.length : null } };
}
function localDateKey(value) {
  const date = new Date(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function stateFor(service) {
  if (!service || typeof service.getState !== 'function') throw new AssistantToolError('unavailable', 'Assistant data is unavailable.', 503);
  const value = service.getState();
  if (!value || typeof value !== 'object') throw new AssistantToolError('unavailable', 'Assistant data is unavailable.', 503);
  return value;
}
function array(value) { return Array.isArray(value) ? value : []; }
function publicProfile(state, previewLimit = 400) {
  const profile = state.trainingProfile;
  if (!profile || typeof profile !== 'object') return null;
  // A profile is user-owned prose. Exclude internal ids and unbounded unknown fields.
  const result = {};
  for (const key of ['summary', 'goals', 'experience', 'preferences', 'equipment', 'constraints', 'schedule', 'updatedAt', 'updated_at']) {
    if (typeof profile[key] === 'string') {
      result[key] = profile[key].slice(0, previewLimit);
      if (profile[key].length > previewLimit) result[`${key}Truncated`] = true;
    }
    else if (Array.isArray(profile[key])) {
      const values = profile[key].filter((item) => typeof item === 'string');
      result[key] = values.slice(0, 5).map((item) => item.slice(0, 100));
      if (values.length > 5 || values.some((item) => item.length > 100)) result[`${key}Truncated`] = true;
    }
  }
  return result;
}
function visibleRoutine(routine) {
  return {
    id: routine.id,
    title: routine.title ?? '',
    notes: routine.notes ?? null,
    folder_id: routine.folder_id ?? null,
    exercises: array(routine.exercises).map((exercise) => ({
      index: Number.isInteger(exercise.index) ? exercise.index : null,
      title: exercise.title ?? '',
      exercise_template_id: exercise.exercise_template_id ?? null,
      notes: exercise.notes ?? null,
      rest_seconds: exercise.rest_seconds ?? null,
      sets: array(exercise.sets).map((set) => ({
        index: Number.isInteger(set.index) ? set.index : null,
        type: set.type ?? null,
        weight_kg: set.weight_kg ?? null,
        reps: set.reps ?? null,
        rep_range: set.rep_range ?? null,
        duration_seconds: set.duration_seconds ?? null,
        distance_meters: set.distance_meters ?? null,
      })),
    })),
  };
}
function routineSummary(routine) { return { id: routine.id, title: routine.title ?? '', exerciseCount: array(routine.exercises).length, baseHash: entityHash(routine) }; }
function visibleProgram(program) {
  return { id: program.id, title: program.title, description: program.description ?? '', start_date: program.start_date ?? null, duration_weeks: program.duration_weeks ?? null, days: array(program.days).map((day) => ({ label: day.label, routineId: day.routineId })) };
}
function programSummary(program) { return { id: program.id, title: program.title ?? '', dayCount: array(program.days).length, start_date: program.start_date ?? null, duration_weeks: program.duration_weeks ?? null, baseHash: entityHash(program) }; }
function templates(state) { return array(state.exerciseTemplates); }
function templateFor(state, id) { return templates(state).find((template) => template.id === id); }
function exerciseSummary(state, template) {
  return { id: template.id, title: template.title ?? '', type: template.type ?? null, primary: template.primary_muscle_group ?? null, secondary: array(template.secondary_muscle_groups), equipment: template.equipment ?? null };
}
function setSummary(set) {
  return { type: set.type ?? null, weight_kg: set.weight_kg ?? null, reps: set.reps ?? null, rep_range: set.rep_range ?? null, duration_seconds: set.duration_seconds ?? null, distance_meters: set.distance_meters ?? null };
}
function compactRoutine(state, routine, offset, limit, setOffset, setLimit) {
  const source = array(routine.exercises);
  const exercisePage = page(source, offset, limit);
  const exercises = exercisePage.items.map((exercise, position) => {
    const sets = page(array(exercise.sets), setOffset, setLimit);
    return {
      index: Number.isInteger(exercise.index) ? exercise.index : offset + position,
      title: exercise.title ?? '', exercise_template_id: exercise.exercise_template_id ?? null,
      primary: templateFor(state, exercise.exercise_template_id)?.primary_muscle_group ?? null,
      notes: typeof exercise.notes === 'string' ? exercise.notes.slice(0, MAX_NOTE_LENGTH) : null,
      notesTruncated: typeof exercise.notes === 'string' && exercise.notes.length > MAX_NOTE_LENGTH,
      rest_seconds: exercise.rest_seconds ?? null,
      sets: sets.items.map(setSummary),
      setPage: sets.page,
    };
  });
  return { id: routine.id, title: routine.title ?? '', notes: typeof routine.notes === 'string' ? routine.notes.slice(0, MAX_NOTE_LENGTH) : null, notesTruncated: typeof routine.notes === 'string' && routine.notes.length > MAX_NOTE_LENGTH, baseHash: entityHash(routine), exercises, page: exercisePage.page };
}
function trainingAggregate(workouts, weeks, templatesById, now = new Date()) {
  const selected = filterByPeriod(workouts, String(weeks), now);
  let workingSets = 0; let externalLoadSets = 0; let volumeKg = 0;
  for (const workout of selected) for (const exercise of array(workout.exercises)) for (const set of array(exercise.sets)) {
    if (isWorkingSet(set)) workingSets += 1;
    const volume = setVolume(set, exercise, templatesById);
    if (volume > 0) { externalLoadSets += 1; volumeKg += volume; }
  }
  return { weeks, workouts: selected.length, workingSets, externalLoadSets, volumeKg: Math.round(volumeKg * 100) / 100 };
}
function proposalSummary(proposal) {
  return { id: proposal.id, revision: proposal.revision, status: proposal.status, title: proposal.title ?? '', createdAt: proposal.createdAt ?? proposal.created_at ?? null, updatedAt: proposal.updatedAt ?? proposal.updated_at ?? null };
}
function proposalHeader(proposal) {
  return {
    ...proposalSummary(proposal),
    rationalePreview: typeof proposal.rationale === 'string' ? proposal.rationale.slice(0, 400) : '',
    rationaleTruncated: typeof proposal.rationale === 'string' && proposal.rationale.length > 400,
    feedback: typeof proposal.feedback === 'string' ? proposal.feedback.slice(0, 400) : proposal.feedback ?? null,
    feedbackTruncated: typeof proposal.feedback === 'string' && proposal.feedback.length > 400,
    routineChanges: array(proposal.routines).slice(0, 10).map((entry) => ({ key: entry.key, targetId: entry.targetId ?? null, title: String(entry.after?.title ?? entry.before?.title ?? '').slice(0, 80) })),
    programChanges: array(proposal.programs).slice(0, 10).map((entry) => ({ key: entry.key, targetId: entry.targetId ?? null, title: String(entry.after?.title ?? entry.before?.title ?? '').slice(0, 80) })),
    history: array(proposal.history).slice(0, 10).map((entry) => ({ revision: entry.revision, status: entry.status })),
  };
}
function textDetail(value, offset, limit) {
  const source = typeof value === 'string' ? value : '';
  const chunk = source.slice(offset, offset + limit);
  return { value: chunk, page: { offset, limit, total: source.length, nextOffset: offset + chunk.length < source.length ? offset + chunk.length : null } };
}
function proposalRoutineDetail(entry, offset, limit, setOffset, setLimit, textOffset, textLimit) {
  const after = entry?.after;
  if (!after || typeof after !== 'object') throw new AssistantToolError('bad_record', 'Proposal routine is invalid.', 502);
  const exercisePage = page(array(after.exercises), offset, limit);
  const exercises = exercisePage.items.map((exercise, position) => {
    const sets = page(array(exercise.sets), setOffset, setLimit);
    return { index: offset + position, title: exercise.title ?? '', exercise_template_id: exercise.exercise_template_id ?? null, notes: textDetail(exercise.notes, textOffset, textLimit), rest_seconds: exercise.rest_seconds ?? null, sets: sets.items.map(setSummary), setPage: sets.page };
  });
  return { key: entry.key, targetId: entry.targetId ?? null, baseHash: entry.baseHash ?? null, before: entry.before ? routineSummary(entry.before) : null, after: { title: after.title ?? '', notes: textDetail(after.notes, textOffset, textLimit), exercises, page: exercisePage.page } };
}
function proposalProgramDetail(entry, offset, limit, textOffset, textLimit) {
  const after = entry?.after;
  if (!after || typeof after !== 'object') throw new AssistantToolError('bad_record', 'Proposal program is invalid.', 502);
  const days = page(array(after.days), offset, limit);
  return { key: entry.key, targetId: entry.targetId ?? null, baseHash: entry.baseHash ?? null, before: entry.before ? programSummary(entry.before) : null, after: { title: after.title ?? '', description: textDetail(after.description, textOffset, textLimit), start_date: after.start_date ?? null, duration_weeks: after.duration_weeks ?? null, days: days.items, page: days.page } };
}
function clip(value, max) {
  const source = typeof value === 'string' ? value : '';
  return source.length > max ? `${source.slice(0, max - 1)}…` : source;
}
/** Drops empty values so a row costs only what it says. */
function present(row) { return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null && value !== undefined)); }
function analysisSet(set) {
  if (!set) return null;
  return present({ date: set.date, sets: set.sets, loadKg: set.loadKg, reps: Array.isArray(set.reps) ? set.reps.slice(0, 10) : set.reps, seconds: set.seconds, e1rmKg: set.e1rmKg, range: set.range });
}
function analysisExercise(entry) {
  return present({
    templateId: entry.templateId, title: clip(entry.title, 80), muscle: entry.muscle, kind: entry.kind, planned: entry.planned,
    verdict: entry.verdict, comparable: entry.comparable, changePct: entry.changePct, marginPct: entry.marginPct, slopePctPerWeek: entry.slopePctPerWeek,
    exposures: entry.exposures, adherence: entry.adherence, repMin: entry.repMin, repMax: entry.repMax,
    start: analysisSet(entry.start), end: analysisSet(entry.end), best: analysisSet(entry.best), last: analysisSet(entry.last),
    newBest: entry.newBest, stalled: entry.stalled, sessionsSinceBest: entry.sessionsSinceBest,
  });
}
function analysisWeek(week) {
  return present({ week: week.week, startDate: week.startDate, endDate: week.endDate, state: week.state, sessions: week.sessions, planned: week.planned, sets: week.sets, setsPlanned: week.setsPlanned, minutes: week.minutes, days: array(week.days).map((day) => day.state) });
}
function analysisNotes(entries) { return array(entries).map((entry) => present({ code: entry.code, tone: entry.tone, title: clip(entry.title, 120), detail: clip(entry.detail, 320) })); }
/** One page of rows, shortened until the whole answer fits the transport budget. */
function fittedPage(head, key, rows, offset, limit) {
  let size = limit;
  for (;;) {
    const selected = page(rows, offset, size);
    const result = { ...head, [key]: selected.items, page: selected.page };
    if (size === 1 || Buffer.byteLength(JSON.stringify(result)) <= MAX_RESULT_BYTES) return result;
    size -= 1;
  }
}
function analysisSection({ analysis, updatedAt }, section, offset, limit) {
  const plan = analysis.plan ?? {};
  const head = { programId: analysis.programId, title: clip(analysis.title, 160), section, status: analysis.status, basis: analysis.basis, asOf: analysis.asOf, units: ANALYSIS_UNITS, note: ANALYSIS_NOTES[section] };
  if (section === 'weeks') {
    const days = array(analysis.days).map((day) => present({ label: clip(day.label, 40), title: clip(day.title, 60), routineId: day.routineId, done: day.done, due: day.due, medianMinutes: day.medianMinutes }));
    return fittedPage({ ...head, days }, 'weeks', array(analysis.weeks).map(analysisWeek), offset, limit);
  }
  if (section === 'exercises') return fittedPage(head, 'exercises', array(analysis.exercises).map(analysisExercise), offset, limit);
  if (section === 'muscles') {
    const rows = array(analysis.muscles).map(({ id, label, planned, actual, plannedDirect, actualDirect }) => present({ id, label, planned, actual, plannedDirect, actualDirect }));
    return fittedPage(head, 'muscles', rows, offset, limit);
  }
  if (section === 'next') {
    const rows = array(analysis.next?.carryOver).map((entry) => present({ ...entry, title: clip(entry.title, 80) }));
    return fittedPage({ ...head, sessionsPerWeek: analysis.next?.sessionsPerWeek ?? null, considerations: analysisNotes(analysis.next?.considerations) }, 'carryOver', rows, offset, limit);
  }
  if (section === 'recovery') return { ...head, recovery: analysis.recovery ?? null };
  const gaps = array(analysis.gaps);
  return {
    ...head, updatedAt, period: analysis.period, plan: { cycleWeeks: plan.cycleWeeks ?? null, sessionsPerWeek: plan.sessionsPerWeek ?? null, days: array(plan.days).length },
    verdict: { headline: clip(analysis.verdict?.headline, 200), detail: clip(analysis.verdict?.detail, 400) },
    totals: analysis.totals, findings: analysisNotes(analysis.findings), pace: analysis.pace ?? null,
    gapCount: gaps.length, gaps: gaps.slice(0, 10),
    assumptions: array(analysis.assumptions).slice(0, 8).map((entry) => clip(entry, 240)),
  };
}
/** The compact library row. Never the full summary, notes, or stored text. */
function knowledgeRow(source) {
  return {
    id: source.id, kind: source.kind ?? null, title: source.title ?? '', creator: source.creator ?? '', host: source.host ?? '',
    url: source.url ?? null, published_on: source.published_on ?? null, duration_minutes: source.duration_minutes ?? null,
    topics: array(source.topics), tags: array(source.tags), rating: source.rating ?? null, status: source.status ?? null,
    summary_by: source.summary_by ?? null, summaryPreview: summaryPreview(source, MAX_SUMMARY_PREVIEW), hasContent: Boolean(source.has_content),
  };
}
async function knowledgeCall(service, method, ...args) {
  if (!service || typeof service[method] !== 'function') throw new AssistantToolError('unavailable', 'Knowledge library is unavailable.', 503);
  try { return await service[method](...args); }
  catch (error) {
    if (error?.code === 'not_found') throw new AssistantToolError('not_found', 'Source was not found.', 404);
    // The service's own messages are user-facing already ("Title is required.",
    // the duplicate-link title); only the transport codes are translated.
    if (error?.code === 'validation') throw new AssistantToolError('validation', error.message);
    if (error?.code === 'duplicate_url') throw new AssistantToolError('conflict', error.message, 409);
    throw error;
  }
}
function stringList(value, label, { max, itemMax = 40, allowed = null } = {}) {
  if (!Array.isArray(value)) throw new AssistantToolError('validation', `${label} must be a list.`);
  if (value.length > max) throw new AssistantToolError('validation', `${label} may hold at most ${max} entries.`);
  return value.map((item) => {
    if (typeof item !== 'string' || !item.trim() || item.length > itemMax) throw new AssistantToolError('validation', `${label} entries must be short text.`);
    if (allowed && !allowed.includes(item)) throw new AssistantToolError('validation', `${label} entry "${item}" is not supported.`);
    return item.trim();
  });
}
/**
 * The fields an assistant may write on a source: what the source *is* and what
 * it *says*. Never the user's own notes, rating, status or reading history;
 * those keys are refused by `only` before this runs. Only keys the caller sent
 * are returned, so the service's partial update leaves the rest untouched.
 */
function knowledgePatch(args) {
  const patch = {};
  if (args.title !== undefined) patch.title = text(args.title, 'title', { required: true, max: 200 });
  if (args.kind !== undefined) patch.kind = choice(args.kind, 'kind', SOURCE_KIND_KEYS);
  if (args.creator !== undefined) patch.creator = text(args.creator, 'creator', { max: 160 }) ?? '';
  if (args.published_on !== undefined) {
    if (args.published_on !== null && (typeof args.published_on !== 'string' || !DATE_PATTERN.test(args.published_on))) throw new AssistantToolError('validation', 'published_on must be YYYY-MM-DD or null.');
    patch.published_on = args.published_on;
  }
  if (args.duration_minutes !== undefined) patch.duration_minutes = args.duration_minutes === null ? null : integer(args.duration_minutes, 'duration_minutes', { min: 1, max: 100_000 });
  if (args.topics !== undefined) patch.topics = stringList(args.topics, 'topics', { max: 8, allowed: TOPIC_KEYS });
  if (args.tags !== undefined) patch.tags = stringList(args.tags, 'tags', { max: 20 });
  if (args.summary !== undefined) patch.summary = text(args.summary, 'summary', { max: 8000 }) ?? '';
  return patch;
}
/** The library is not part of `getState()`, so the count is one bounded search. */
async function knowledgeCount(service) {
  if (!service || typeof service.searchKnowledge !== 'function') return 0;
  const total = (await service.searchKnowledge({ status: 'all', limit: 1 }))?.page?.total;
  return Number.isInteger(total) ? total : 0;
}
function bounded(value) {
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded) <= MAX_RESULT_BYTES) return value;
  if (value && typeof value === 'object' && Number.isInteger(value.revision) && Array.isArray(value.routines) && Array.isArray(value.programs)) {
    return {
      ...proposalSummary(value),
      feedback: typeof value.feedback === 'string' ? value.feedback.slice(0, 1000) : value.feedback ?? null,
      routines: value.routines.map((entry) => ({ key: entry.key, targetId: entry.targetId ?? null, title: entry.after?.title ?? entry.before?.title ?? '' })).slice(0, 10),
      programs: value.programs.map((entry) => ({ key: entry.key, targetId: entry.targetId ?? null, title: entry.after?.title ?? entry.before?.title ?? '' })).slice(0, 10),
      truncated: true,
      message: 'Proposal detail exceeded the assistant response budget. Retrieve target routines or programs separately before revising.',
    };
  }
  // Callers use already-paged structures. Keep an explicit signal if an unusual
  // title/note payload still exceeds the transport budget.
  return { truncated: true, message: 'Result exceeded the assistant response budget. Use the supplied pagination fields to request a smaller page.' };
}

const schemas = {
  empty: { type: 'object', additionalProperties: false },
  page: { type: 'object', additionalProperties: false, properties: { query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 20 }, offset: { type: 'integer', minimum: 0 } } },
};
const proposalSetSchema = {
  type: 'object', additionalProperties: false, required: ['type'], properties: {
    type: { type: 'string', enum: ['warmup', 'normal', 'failure', 'dropset'] }, weight_kg: { type: ['number', 'null'], minimum: 0 }, reps: { type: ['integer', 'null'], minimum: 0 }, duration_seconds: { type: ['integer', 'null'], minimum: 0 }, distance_meters: { type: ['number', 'null'], minimum: 0 },
    rep_range: { type: ['object', 'null'], additionalProperties: false, required: ['start', 'end'], properties: { start: { type: ['integer', 'null'], minimum: 1 }, end: { type: ['integer', 'null'], minimum: 1 } } },
  },
};
const proposalExerciseSchema = {
  type: 'object', additionalProperties: false, required: ['exercise_template_id', 'sets'], properties: {
    exercise_template_id: { type: 'string', minLength: 1, maxLength: 255 }, notes: { type: ['string', 'null'], maxLength: 4000 }, rest_seconds: { type: ['integer', 'null'], minimum: 0 }, sets: { type: 'array', minItems: 1, maxItems: 50, items: proposalSetSchema },
  },
};
const proposalRoutineSchema = {
  type: 'object', additionalProperties: false, required: ['title', 'exercises'], properties: {
    title: { type: 'string', minLength: 1, maxLength: 160 }, notes: { type: ['string', 'null'], maxLength: 4000 }, exercises: { type: 'array', minItems: 1, maxItems: 50, items: proposalExerciseSchema },
  },
};
const proposalRoutineEntrySchema = {
  type: 'object', additionalProperties: false, required: ['key', 'routine'], properties: {
    key: { type: 'string', minLength: 1, maxLength: 255 }, targetId: { type: 'string', minLength: 1, maxLength: 255 }, baseHash: { type: 'string', minLength: 64, maxLength: 64 }, routine: proposalRoutineSchema,
  },
};
const proposalProgramDaySchema = {
  type: 'object', additionalProperties: false, required: ['label'], oneOf: [{ required: ['routineId'] }, { required: ['routineKey'] }], properties: {
    label: { type: 'string', minLength: 1, maxLength: 100 }, routineId: { type: 'string', minLength: 1, maxLength: 255 }, routineKey: { type: 'string', minLength: 1, maxLength: 255 },
  },
};
const proposalProgramSchema = {
  type: 'object', additionalProperties: false, required: ['title', 'days'], properties: {
    title: { type: 'string', minLength: 1, maxLength: 160 }, description: { type: 'string', maxLength: 4000 }, start_date: { type: ['string', 'null'], pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, duration_weeks: { type: ['integer', 'null'], minimum: 1, maximum: 52 }, days: { type: 'array', minItems: 1, maxItems: 14, items: proposalProgramDaySchema },
  },
};
const proposalProgramEntrySchema = {
  type: 'object', additionalProperties: false, required: ['key', 'program'], properties: {
    key: { type: 'string', minLength: 1, maxLength: 255 }, targetId: { type: 'string', minLength: 1, maxLength: 255 }, baseHash: { type: 'string', minLength: 64, maxLength: 64 }, program: proposalProgramSchema,
  },
};
const proposalInputSchema = {
  type: 'object', additionalProperties: false, required: ['requestId', 'title', 'rationale', 'routines', 'programs'], properties: {
    requestId: { type: 'string', format: 'uuid' }, id: { type: 'string', format: 'uuid' }, expectedRevision: { type: 'integer', minimum: 1 }, title: { type: 'string', minLength: 1, maxLength: 160 }, rationale: { type: 'string', minLength: 1, maxLength: 12000 }, routines: { type: 'array', maxItems: 10, items: proposalRoutineEntrySchema }, programs: { type: 'array', maxItems: 10, items: proposalProgramEntrySchema },
  },
};

const knowledgeFieldSchemas = {
  title: { type: 'string', minLength: 1, maxLength: 200 },
  kind: { type: 'string', enum: SOURCE_KIND_KEYS },
  creator: { type: 'string', maxLength: 160 },
  published_on: { type: ['string', 'null'], pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
  duration_minutes: { type: ['integer', 'null'], minimum: 1, maximum: 100000 },
  topics: { type: 'array', maxItems: 8, items: { type: 'string', enum: TOPIC_KEYS } },
  tags: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 40 } },
  summary: { type: 'string', maxLength: 8000 },
};
const KNOWLEDGE_FIELD_KEYS = Object.keys(knowledgeFieldSchemas);

export const ASSISTANT_TOOLS = [
  { name: 'corpus_summary', description: 'Return a compact training profile and recent aggregate, without raw workout history.', inputSchema: schemas.empty },
  { name: 'corpus_search_exercises', description: 'Search imported exercise templates by title, muscle, or equipment.', inputSchema: { type: 'object', additionalProperties: false, required: ['query'], properties: { query: { type: 'string', minLength: 1, maxLength: 160 }, muscle: { type: 'string', maxLength: 100 }, equipment: { type: 'string', maxLength: 100 }, limit: { type: 'integer', minimum: 1, maximum: 20 }, offset: { type: 'integer', minimum: 0 } } } },
  { name: 'corpus_list_routines', description: 'List bounded routine summaries and review hashes.', inputSchema: schemas.page },
  { name: 'corpus_get_routine', description: 'Get a paged routine detail. Exercise and set pages are deliberately bounded.', inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', minLength: 1, maxLength: 255 }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 10 }, setOffset: { type: 'integer', minimum: 0 }, setLimit: { type: 'integer', minimum: 1, maximum: 10 } } } },
  { name: 'corpus_list_programs', description: 'List bounded program summaries and review hashes, with a short analysis headline per program: status, attendance, and how many lifts progressed.', inputSchema: schemas.page },
  { name: 'corpus_get_program', description: 'Get a paged program detail.', inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', minLength: 1, maxLength: 255 }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 14 } } } },
  { name: 'corpus_program_analysis', description: 'Read how one program went, running or finished, in one bounded section: overview (result, attendance, findings), weeks, exercises (progress against normal variation, adherence, loads), muscles (planned against performed sets), next (starting loads and options for the next program), or recovery. The recovery section holds sleep, resting heart rate, HRV and body weight: read it only when the user asks about sleep, recovery or body weight.', inputSchema: { type: 'object', additionalProperties: false, required: ['programId'], properties: { programId: { type: 'string', minLength: 1, maxLength: 255 }, section: { type: 'string', enum: ANALYSIS_SECTIONS }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 20 } } } },
  { name: 'corpus_workout_summary', description: 'Return date-filtered aggregate training progress and volume, never raw workout sets.', inputSchema: { type: 'object', additionalProperties: false, required: ['weeks'], properties: { weeks: { type: 'integer', minimum: 1, maximum: 52 }, exerciseId: { type: 'string', maxLength: 255 }, routineId: { type: 'string', maxLength: 255 } } } },
  { name: 'corpus_muscle_coverage', description: 'Summarize routine or program muscle coverage from exercise metadata.', inputSchema: { type: 'object', additionalProperties: false, properties: { routineId: { type: 'string', maxLength: 255 }, programId: { type: 'string', maxLength: 255 } } } },
  { name: 'corpus_list_proposals', description: 'List bounded proposal summaries awaiting review or with a status filter.', inputSchema: { type: 'object', additionalProperties: false, properties: { status: { type: 'string', maxLength: 32 }, limit: { type: 'integer', minimum: 1, maximum: 10 }, offset: { type: 'integer', minimum: 0 } } } },
  { name: 'corpus_get_proposal', description: 'Get a bounded proposal summary, rationale page, or one paged proposed routine/program entity for revision.', inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', minLength: 1, maxLength: 255 }, kind: { type: 'string', enum: ['summary', 'rationale', 'routine', 'program'] }, index: { type: 'integer', minimum: 0 }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 10 }, setOffset: { type: 'integer', minimum: 0 }, setLimit: { type: 'integer', minimum: 1, maximum: 10 }, textOffset: { type: 'integer', minimum: 0 }, textLimit: { type: 'integer', minimum: 1, maximum: 1000 } } } },
  { name: 'corpus_submit_proposal', description: 'Save a reviewable draft proposal. This does not approve, publish, or sync it.', inputSchema: proposalInputSchema },
  { name: 'corpus_get_profile', description: 'Return a compact profile preview or one paged goals, equipment, constraints, or schedule field without credentials.', inputSchema: { type: 'object', additionalProperties: false, properties: { field: { type: 'string', enum: ['goals', 'equipment', 'constraints', 'schedule'] }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 2000 } } } },
  { name: 'corpus_search_knowledge', description: 'Search the saved knowledge library of videos, podcasts, articles, and papers by text, topic, tag, kind, or status.', inputSchema: { type: 'object', additionalProperties: false, properties: { query: { type: 'string', maxLength: 160 }, topic: { type: 'string', enum: TOPIC_KEYS }, tag: { type: 'string', maxLength: 40 }, kind: { type: 'string', enum: SOURCE_KIND_KEYS }, status: { type: 'string', enum: KNOWLEDGE_STATUSES }, limit: { type: 'integer', minimum: 1, maximum: 10 }, offset: { type: 'integer', minimum: 0 } } } },
  { name: 'corpus_get_knowledge_source', description: 'Get one saved source and a bounded text page of its summary, notes, or stored full text.', inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', minLength: 1, maxLength: 255 }, section: { type: 'string', enum: KNOWLEDGE_SECTIONS }, textOffset: { type: 'integer', minimum: 0 }, textLimit: { type: 'integer', minimum: 1, maximum: 2000 } } } },
  { name: 'corpus_add_knowledge_source', description: 'Save a new source (link, title, kind, creator, topics, tags, summary) to the knowledge library. Only when the user asks to save it.', inputSchema: { type: 'object', additionalProperties: false, required: ['title'], properties: { url: { type: 'string', maxLength: 2048 }, ...knowledgeFieldSchemas } } },
  { name: 'corpus_annotate_knowledge_source', description: 'Fill in a saved source on request: write or revise its summary (stored as an assistant draft), add tags and topics, or correct its title, kind, creator, date or duration. Never touches the user\'s notes, rating or status.', inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', minLength: 1, maxLength: 255 }, ...knowledgeFieldSchemas, overwriteSummary: { type: 'boolean', description: 'Required to replace a summary the user wrote themselves.' }, replaceTags: { type: 'boolean', description: 'Replace the tag list instead of adding to it.' } } } },
  { name: 'corpus_save_knowledge_content', description: 'Store the full text or transcript of a saved source so it can be summarised later. Text longer than 120000 characters must be pasted in Corpus instead.', inputSchema: { type: 'object', additionalProperties: false, required: ['id', 'text'], properties: { id: { type: 'string', minLength: 1, maxLength: 255 }, text: { type: 'string', minLength: 1, maxLength: KNOWLEDGE_TEXT_MAX } } } },
  { name: 'corpus_workflow', description: 'Read one fixed Corpus assistant workflow when workspace skill instructions are unavailable.', inputSchema: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string', enum: Object.keys(WORKFLOW_FILES) } } } },
];

export async function callAssistantTool(service, name, args = {}) {
  const tool = ASSISTANT_TOOLS.find((item) => item.name === name);
  if (!tool) throw new AssistantToolError('not_found', 'Assistant tool was not found.', 404);
  object(args); // Do not rely on an MCP client respecting JSON Schema.
  const state = stateFor(service);
  let result;
  switch (name) {
    case 'corpus_summary': {
      only(args, []);
      result = { mode: state.mode === 'live' ? 'live' : 'demo', timestamp: new Date().toISOString(), counts: { workouts: array(state.workouts).length, routines: array(state.routines).length, exerciseTemplates: templates(state).length, programs: array(state.programs).length, proposals: array(state.proposals).length, knowledgeSources: await knowledgeCount(service) }, profile: publicProfile(state, 200), programs: array(state.programs).slice(0, 5).map(programSummary), recent8Weeks: trainingAggregate(array(state.workouts), 8, templateMap(templates(state))) };
      break;
    }
    case 'corpus_search_exercises': {
      only(args, ['query', 'muscle', 'equipment', 'limit', 'offset']); const query = text(args.query, 'query', { required: true }); const muscle = text(args.muscle, 'muscle', { max: 100 }); const equipment = text(args.equipment, 'equipment', { max: 100 }); const { offset, limit } = boundedPage(args, { limit: 10, maximum: 20 });
      result = page(templates(state).filter((item) => matching(item.title, query) && (!muscle || matching(item.primary_muscle_group, muscle) || array(item.secondary_muscle_groups).some((value) => matching(value, muscle))) && (!equipment || matching(item.equipment, equipment))).map((item) => exerciseSummary(state, item)), offset, limit); break;
    }
    case 'corpus_list_routines': {
      only(args, ['query', 'limit', 'offset']); const query = text(args.query, 'query'); const { offset, limit } = boundedPage(args, { limit: 10, maximum: 10 }); result = page(array(state.routines).filter((routine) => matching(routine.title, query)).map(routineSummary), offset, limit); break;
    }
    case 'corpus_get_routine': {
      only(args, ['id', 'offset', 'limit', 'setOffset', 'setLimit']); const id = text(args.id, 'id', { required: true, max: 255 }); const routine = array(state.routines).find((item) => item.id === id); if (!routine) throw new AssistantToolError('not_found', 'Routine was not found.', 404); result = compactRoutine(state, routine, integer(args.offset, 'offset', { fallback: 0 }), integer(args.limit, 'limit', { min: 1, max: 10, fallback: 10 }), integer(args.setOffset, 'setOffset', { fallback: 0 }), integer(args.setLimit, 'setLimit', { min: 1, max: 10, fallback: 10 })); break;
    }
    case 'corpus_list_programs': {
      only(args, ['query', 'limit', 'offset']); const query = text(args.query, 'query'); const { offset, limit } = boundedPage(args, { limit: 10, maximum: 10 }); result = page(array(state.programs).filter((program) => matching(program.title, query)).map(programSummary), offset, limit);
      // The hash covers the program alone, so a new session never makes a draft stale.
      const headlines = typeof service.getProgramAnalysisHeadlines === 'function' ? await service.getProgramAnalysisHeadlines() : new Map();
      result.items = result.items.map((item) => ({ ...item, analysis: headlines.get(item.id) ?? null })); break;
    }
    case 'corpus_get_program': {
      only(args, ['id', 'offset', 'limit']); const id = text(args.id, 'id', { required: true, max: 255 }); const program = array(state.programs).find((item) => item.id === id); if (!program) throw new AssistantToolError('not_found', 'Program was not found.', 404); const { offset, limit } = boundedPage(args, { limit: 14, maximum: 14 }); result = { ...visibleProgram(program), baseHash: entityHash(program), ...page(array(program.days), offset, limit), days: undefined }; result.days = result.items; delete result.items; break;
    }
    case 'corpus_program_analysis': {
      only(args, ['programId', 'section', 'offset', 'limit']);
      const programId = text(args.programId, 'programId', { required: true, max: 255 }); const section = choice(args.section, 'section', ANALYSIS_SECTIONS) ?? 'overview';
      if (UNPAGED_ANALYSIS_SECTIONS.includes(section) && (args.offset !== undefined || args.limit !== undefined)) throw new AssistantToolError('validation', 'This section does not accept pagination fields.');
      const { offset, limit } = boundedPage(args, { limit: 10, maximum: 20 });
      if (typeof service.getProgramAnalysis !== 'function') throw new AssistantToolError('unavailable', 'Program analysis is unavailable.', 503);
      let found;
      try { found = await service.getProgramAnalysis(programId); }
      catch (error) { if (error?.code === 'not_found') throw new AssistantToolError('not_found', 'Program was not found.', 404); throw error; }
      result = analysisSection(found, section, offset, limit); break;
    }
    case 'corpus_workout_summary': {
      only(args, ['weeks', 'exerciseId', 'routineId']); const weeks = integer(args.weeks, 'weeks', { min: 1, max: 52 }); const exerciseId = text(args.exerciseId, 'exerciseId', { max: 255 }); const routineId = text(args.routineId, 'routineId', { max: 255 }); const now = new Date(); const templatesById = templateMap(templates(state));
      const scoped = filterByPeriod(array(state.workouts), String(weeks), now)
        .filter((workout) => !routineId || workout.routine_id === routineId)
        .map((workout) => ({ ...workout, exercises: array(workout.exercises).filter((exercise) => !exerciseId || String(exercise.exercise_template_id) === exerciseId) }))
        .filter((workout) => !exerciseId || workout.exercises.length > 0);
      const aggregate = trainingAggregate(scoped, weeks, templatesById, now);
      const progress = weeklySeries(scoped, String(weeks), now, templatesById).map((point) => ({ weekStart: localDateKey(point.start), workouts: point.workouts, volumeKg: Math.round(point.volumeKg * 100) / 100, strengthBestKg: null }));
      if (exerciseId) {
        const byWeek = new Map(progress.map((point) => [point.weekStart, point]));
        for (const workout of scoped) for (const exercise of array(workout.exercises)) if (isExternalLoadExercise(exercise, templatesById)) for (const set of array(exercise.sets)) {
          if (!isWorkingSet(set) || !setVolume(set, exercise, templatesById)) continue;
          const week = new Date(workout.start_time); week.setHours(0, 0, 0, 0); week.setDate(week.getDate() - ((week.getDay() + 6) % 7));
          const point = byWeek.get(localDateKey(week)); const weight = Number(set.weight_kg);
          if (point && Number.isFinite(weight) && weight > 0) point.strengthBestKg = Math.max(point.strengthBestKg ?? 0, weight);
        }
      }
      result = { ...aggregate, routineId, exerciseId, aggregation: 'calendar weeks beginning Monday; volumeKg uses working external-load sets only', progress, ...(exerciseId ? {} : { strengthBestKg: 'Provide exerciseId for a comparable strength progression.' }) }; break;
    }
    case 'corpus_muscle_coverage': {
      only(args, ['routineId', 'programId']); const routineId = text(args.routineId, 'routineId', { max: 255 }); const programId = text(args.programId, 'programId', { max: 255 }); if (Boolean(routineId) === Boolean(programId)) throw new AssistantToolError('validation', 'Provide exactly one of routineId or programId.'); let routines = [];
      let coverage;
      if (routineId) { const routine = array(state.routines).find((item) => item.id === routineId); if (!routine) throw new AssistantToolError('not_found', 'Routine was not found.', 404); coverage = buildMuscleCoverage({ routine, routines: array(state.routines), exerciseTemplates: templates(state) }); } else { const program = array(state.programs).find((item) => item.id === programId); if (!program) throw new AssistantToolError('not_found', 'Program was not found.', 404); coverage = buildMuscleCoverage({ program, routines: array(state.routines), exerciseTemplates: templates(state) }); }
      result = { routineId: routineId ?? null, programId: programId ?? null, scope: coverage.scope, dayCount: coverage.dayCount, exerciseCount: coverage.exerciseCount, workingSetCount: coverage.workingSetCount, missing: { routines: coverage.missingRoutineCount, templates: coverage.missingTemplateCount, muscles: coverage.missingMuscleCount }, muscles: coverage.muscles.filter((muscle) => muscle.primaryExercises || muscle.secondaryExercises).map((muscle) => ({ id: muscle.id, label: muscle.label, primaryExercises: muscle.primaryExercises, secondaryExercises: muscle.secondaryExercises, primaryWorkingSets: muscle.primarySets, secondaryWorkingSets: muscle.secondarySets })) }; break;
    }
    case 'corpus_list_proposals': {
      only(args, ['status', 'limit', 'offset']); const status = text(args.status, 'status', { max: 32 }); const { offset, limit } = boundedPage(args, { limit: 10, maximum: 10 }); result = page(array(state.proposals).filter((proposal) => !status || proposal.status === status).map(proposalSummary), offset, limit); break;
    }
    case 'corpus_get_proposal': {
      only(args, ['id', 'kind', 'index', 'offset', 'limit', 'setOffset', 'setLimit', 'textOffset', 'textLimit']); const id = text(args.id, 'id', { required: true, max: 255 }); const kind = args.kind === undefined ? 'summary' : args.kind; if (!['summary', 'rationale', 'routine', 'program'].includes(kind)) throw new AssistantToolError('validation', 'Proposal detail kind is invalid.'); if (typeof service.getProposal !== 'function') throw new AssistantToolError('unavailable', 'Proposal details are unavailable.', 503); const proposal = await service.getProposal(id); if (!proposal) throw new AssistantToolError('not_found', 'Proposal was not found.', 404);
      if (kind === 'summary') { if (args.index !== undefined || args.offset !== undefined || args.limit !== undefined || args.setOffset !== undefined || args.setLimit !== undefined || args.textOffset !== undefined || args.textLimit !== undefined) throw new AssistantToolError('validation', 'Summary does not accept pagination fields.'); result = proposalHeader(proposal); break; }
      const offset = integer(args.offset, 'offset', { fallback: 0 }); const limit = integer(args.limit, 'limit', { min: 1, max: kind === 'routine' ? 1 : 10, fallback: kind === 'routine' ? 1 : 10 });
      const textOffset = integer(args.textOffset, 'textOffset', { fallback: 0 }); const textLimit = integer(args.textLimit, 'textLimit', { min: 1, max: 1000, fallback: 1000 });
      if (kind === 'rationale') { if (args.index !== undefined || args.setOffset !== undefined || args.setLimit !== undefined || args.textOffset !== undefined || args.textLimit !== undefined) throw new AssistantToolError('validation', 'Rationale uses offset and limit only.'); const rationale = typeof proposal.rationale === 'string' ? proposal.rationale : ''; const chunk = rationale.slice(offset, offset + Math.min(limit * 100, 1000)); result = { ...proposalSummary(proposal), rationale: chunk, page: { offset, limit: Math.min(limit * 100, 1000), total: rationale.length, nextOffset: offset + chunk.length < rationale.length ? offset + chunk.length : null } }; break; }
      const index = integer(args.index, 'index', { fallback: -1, min: 0 }); if (index < 0) throw new AssistantToolError('validation', 'Entity detail needs an index.');
      if (kind === 'routine') { const entry = array(proposal.routines)[index]; if (!entry) throw new AssistantToolError('not_found', 'Proposed routine was not found.', 404); result = { ...proposalSummary(proposal), kind, index, entity: proposalRoutineDetail(entry, offset, limit, integer(args.setOffset, 'setOffset', { fallback: 0 }), integer(args.setLimit, 'setLimit', { min: 1, max: 10, fallback: 10 }), textOffset, textLimit) }; break; }
      if (args.setOffset !== undefined || args.setLimit !== undefined) throw new AssistantToolError('validation', 'Program detail does not accept set pagination.'); const entry = array(proposal.programs)[index]; if (!entry) throw new AssistantToolError('not_found', 'Proposed program was not found.', 404); result = { ...proposalSummary(proposal), kind, index, entity: proposalProgramDetail(entry, offset, limit, textOffset, textLimit) }; break;
    }
    case 'corpus_submit_proposal': {
      only(args, ['requestId', 'id', 'expectedRevision', 'title', 'rationale', 'routines', 'programs']); if (!UUID.test(args.requestId ?? '') || (args.id !== undefined && !UUID.test(args.id))) throw new AssistantToolError('validation', 'Proposal ids must be UUIDs.'); if (typeof service.submitProposal !== 'function') throw new AssistantToolError('unavailable', 'Proposal submission is unavailable.', 503); const proposal = await service.submitProposal(args); result = { id: proposal.id, revision: proposal.revision, status: proposal.status, title: proposal.title }; break;
    }
    case 'corpus_get_profile': {
      only(args, ['field', 'offset', 'limit']);
      if (args.field === undefined) { if (args.offset !== undefined || args.limit !== undefined) throw new AssistantToolError('validation', 'Profile pagination needs a field.'); result = { profile: publicProfile(state) }; break; }
      if (!['goals', 'equipment', 'constraints', 'schedule'].includes(args.field)) throw new AssistantToolError('validation', 'Profile field is invalid.');
      const profile = state.trainingProfile && typeof state.trainingProfile === 'object' ? state.trainingProfile : {}; const source = typeof profile[args.field] === 'string' ? profile[args.field] : ''; const offset = integer(args.offset, 'offset', { fallback: 0 }); const limit = integer(args.limit, 'limit', { min: 1, max: 2000, fallback: 1000 }); const value = source.slice(offset, offset + limit);
      result = { field: args.field, value, page: { offset, limit, total: source.length, nextOffset: offset + value.length < source.length ? offset + value.length : null } }; break;
    }
    case 'corpus_search_knowledge': {
      only(args, ['query', 'topic', 'tag', 'kind', 'status', 'limit', 'offset']);
      const query = text(args.query, 'query'); const tag = text(args.tag, 'tag', { max: 40 });
      const topic = choice(args.topic, 'topic', TOPIC_KEYS); const kind = choice(args.kind, 'kind', SOURCE_KIND_KEYS); const status = choice(args.status, 'status', KNOWLEDGE_STATUSES);
      const { offset, limit } = boundedPage(args, { limit: 10, maximum: 10 });
      // The service owns the one definition of search; pass only what was asked.
      const search = { offset, limit };
      if (query) search.query = query; if (topic !== null) search.topic = topic; if (tag) search.tag = tag;
      if (kind !== null) search.kind = kind; if (status !== null) search.status = status;
      const found = await knowledgeCall(service, 'searchKnowledge', search);
      result = { items: array(found?.items).map(knowledgeRow), page: found?.page ?? { offset, limit, total: 0, nextOffset: null } }; break;
    }
    case 'corpus_get_knowledge_source': {
      only(args, ['id', 'section', 'textOffset', 'textLimit']);
      const id = text(args.id, 'id', { required: true, max: 255 }); const section = choice(args.section, 'section', KNOWLEDGE_SECTIONS) ?? 'summary';
      const textOffset = integer(args.textOffset, 'textOffset', { fallback: 0 }); const textLimit = integer(args.textLimit, 'textLimit', { min: 1, max: 2000, fallback: 2000 });
      const source = await knowledgeCall(service, 'getKnowledgeSource', id);
      if (!source || typeof source !== 'object') throw new AssistantToolError('not_found', 'Source was not found.', 404);
      const body = section === 'content' ? (await knowledgeCall(service, 'getKnowledgeContent', id))?.text : source[section];
      const detail = textDetail(body, textOffset, textLimit);
      result = { ...knowledgeRow(source), section, text: detail.value, page: detail.page }; break;
    }
    case 'corpus_add_knowledge_source': {
      only(args, ['url', ...KNOWLEDGE_FIELD_KEYS]);
      const patch = knowledgePatch(args);
      if (!patch.title) throw new AssistantToolError('validation', 'title is required.');
      const url = text(args.url, 'url', { max: 2048 });
      const saved = await knowledgeCall(service, 'saveKnowledgeSource', { ...(url ? { url } : {}), ...patch }, { author: 'assistant' });
      result = { ...knowledgeRow(saved), created: true }; break;
    }
    case 'corpus_annotate_knowledge_source': {
      only(args, ['id', 'overwriteSummary', 'replaceTags', ...KNOWLEDGE_FIELD_KEYS]);
      const id = text(args.id, 'id', { required: true, max: 255 });
      for (const flag of ['overwriteSummary', 'replaceTags']) if (args[flag] !== undefined && typeof args[flag] !== 'boolean') throw new AssistantToolError('validation', `${flag} must be true or false.`);
      const patch = knowledgePatch(args);
      if (!Object.keys(patch).length) throw new AssistantToolError('validation', 'Provide at least one field to write.');
      const existing = await knowledgeCall(service, 'getKnowledgeSource', id);
      if (!existing || typeof existing !== 'object') throw new AssistantToolError('not_found', 'Source was not found.', 404);
      // A summary the user typed is theirs. An assistant draft may be revised
      // freely; replacing the user's words needs their say-so, passed as a flag.
      if (patch.summary !== undefined && existing.summary && existing.summary_by === 'user' && args.overwriteSummary !== true) {
        throw new AssistantToolError('conflict', 'The user wrote this summary. Ask before replacing it, then pass overwriteSummary: true.', 409);
      }
      // Applying tags means adding: the service keeps the first 20 after
      // normalising, so the existing ones come first and survive.
      if (patch.tags && args.replaceTags !== true) patch.tags = [...array(existing.tags), ...patch.tags];
      if (patch.topics) patch.topics = [...array(existing.topics), ...patch.topics];
      const saved = await knowledgeCall(service, 'saveKnowledgeSource', { id, ...patch }, { author: 'assistant' });
      result = { ...knowledgeRow(saved), written: Object.keys(patch) }; break;
    }
    case 'corpus_save_knowledge_content': {
      only(args, ['id', 'text']);
      const id = text(args.id, 'id', { required: true, max: 255 });
      if (typeof args.text !== 'string' || !args.text.trim()) throw new AssistantToolError('validation', 'text is required.');
      if (args.text.length > KNOWLEDGE_TEXT_MAX) throw new AssistantToolError('validation', `text may hold at most ${KNOWLEDGE_TEXT_MAX} characters; paste longer text in Corpus.`);
      const saved = await knowledgeCall(service, 'saveKnowledgeContent', id, { text: args.text, origin: 'assistant' });
      result = { id, char_count: saved?.char_count ?? 0, origin: saved?.origin ?? 'assistant', updated_at: saved?.updated_at ?? null }; break;
    }
    case 'corpus_workflow': {
      only(args, ['name']);
      if (typeof args.name !== 'string' || !Object.hasOwn(WORKFLOW_FILES, args.name)) throw new AssistantToolError('validation', 'Unknown Corpus workflow.');
      // The enum maps to fixed server-owned files. The argument is never a path.
      const instructions = await readFile(WORKFLOW_FILES[args.name], 'utf8');
      result = { name: args.name, instructions: instructions.slice(0, 4096) };
      break;
    }
    default: throw new AssistantToolError('not_found', 'Assistant tool was not found.', 404);
  }
  return bounded(result);
}
