// Workout › Program analysis (#program-analysis/<id>): how one program went,
// what changed per lift, and what the next one can take from it. Every figure
// comes from the server (docs/program-analysis.md); the words, scales and grid
// come from program-analysis-model.js, and this module only draws them.

import { mountChart, sessionChart, sparkline } from './metric-charts.js';
import { loadBody, panel } from './metrics.js';
import { localDateKey } from './program-timeline.js';
import {
  adherenceText,
  attendanceGrid,
  changeGeometry,
  changeScale,
  exerciseTag,
  lastSetsText,
  marginText,
  muscleRows,
  orderPrograms,
  plannedDone,
  programHash,
  rangeText,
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
} from './program-analysis-model.js';

/* --------------------------------------------------------------------- data */

const cache = new Map();
const inflight = new Map();
/** Bumped by every invalidation, so a reply already in flight cannot re-fill the
 *  cache with an analysis from before a sync or an edit. */
let generation = 0;
/** Changing the picker re-renders the view; the new picker takes the focus back. */
let refocusPicker = false;

export function invalidateProgramAnalysis() {
  generation += 1;
  cache.clear();
  inflight.clear();
}

/** The date is part of the key: an open tab must not show yesterday's weeks. */
function cacheKey(ctx, id) { return `${ctx.state.mode}|${localDateKey(new Date())}|${id}`; }

function loadAnalysis(ctx, id) {
  const key = cacheKey(ctx, id);
  if (cache.has(key)) return Promise.resolve(cache.get(key));
  if (!inflight.has(key)) {
    const era = generation;
    const promise = ctx.api(`/api/programs/${encodeURIComponent(id)}/analysis`)
      .then((data) => {
        if (!data?.analysis) throw new Error('The server returned no analysis for this program.');
        if (era === generation) cache.set(key, data);
        return data;
      })
      .finally(() => { if (inflight.get(key) === promise) inflight.delete(key); });
    inflight.set(key, promise);
  }
  return inflight.get(key);
}

/* ------------------------------------------------------------------- helpers */

function unitOf(ctx) { return ctx.state.settings?.unit === 'lb' ? 'lb' : 'kg'; }

function hidden(element) { element.setAttribute('aria-hidden', 'true'); return element; }

function link(ctx, text, href, className = 'text-button') {
  const anchor = ctx.node('a', className, text);
  anchor.href = href;
  return anchor;
}

/** A control that opens a synced session, or null when it is no longer stored. */
function openSession(ctx, workoutId) {
  const workout = (ctx.state.workouts || []).find((item) => String(item.id) === String(workoutId));
  return workout ? () => ctx.showSession(workout) : null;
}

function legendRow(ctx, entries) {
  const { node, add } = ctx;
  const row = node('div', 'chart-legend');
  for (const [swatch, text] of entries) add(row, add(node('span'), hidden(node('i', swatch)), document.createTextNode(text)));
  return row;
}

function table(ctx, className, headers, rows, scope) {
  const { node, add } = ctx;
  const element = node('table', `sets-table ${className}`.trim());
  const head = node('tr');
  for (const text of headers) { const cell = node('th', '', text); cell.scope = 'col'; head.append(cell); }
  const body = node('tbody');
  for (const row of rows) body.append(add(node('tr'), row.map((cell) => (cell instanceof Node ? add(node('td'), cell) : node('td', '', cell)))));
  add(element, scope ? node('caption', 'sr-only', scope) : null, add(node('thead'), head), body);
  return add(node('div', 'analysis-scroll'), element);
}

/* -------------------------------------------------------------------- result */

function whenText(ctx, analysis) {
  const { formatDay, plural } = ctx.format;
  const { period, status } = analysis;
  if (!period.startDate) return 'No dates set';
  const year = { year: 'numeric', month: 'short', day: 'numeric' };
  const sameYear = period.startDate.slice(0, 4) === period.endDate?.slice(0, 4);
  const range = period.endDate
    ? `${sameYear ? formatDay(period.startDate) : formatDay(period.startDate, year)} – ${formatDay(period.endDate, year)}`
    : `Since ${formatDay(period.startDate, year)}`;
  return status === 'unscheduled' || !period.durationWeeks ? range : `${range} · ${plural(period.durationWeeks, 'week')}`;
}

function resultPanel(ctx, analysis) {
  const { node, add, titleCase } = ctx;
  const { period, status, verdict } = analysis;
  const section = node('section', 'panel analysis-result');
  const meta = node('div', 'analysis-meta');
  add(meta, node('span', `pill status-${status}`, titleCase(status)));
  if (status === 'active' && period.currentWeek) meta.append(node('span', 'pill', `Week ${period.currentWeek} of ${period.durationWeeks}`));
  add(meta, node('span', 'note', whenText(ctx, analysis)));
  add(section,
    add(node('div', 'analysis-verdict'),
      node('p', 'label-caps', analysis.title),
      node('h2', 'analysis-headline', verdict.headline),
      verdict.detail ? node('p', 'analysis-detail', verdict.detail) : null),
    meta);
  if (status === 'active' && period.totalDays) {
    const share = Math.round((period.elapsedDays / period.totalDays) * 100);
    const bar = node('progress', 'program-progress-bar');
    bar.max = period.totalDays;
    bar.value = period.elapsedDays;
    bar.setAttribute('aria-label', `${share}% of program time, day ${period.elapsedDays} of ${period.totalDays}`);
    add(section, add(node('div', 'program-time-progress'),
      node('span', '', 'Time progress'), node('strong', '', `${share}%`), bar,
      node('span', 'program-elapsed', `Day ${period.elapsedDays} of ${period.totalDays}`)));
  }
  if (!analysis.totals.sessions) add(section, add(node('p', 'note'),
    analysis.basis === 'unscheduled' ? 'Set a start date to follow attendance week by week. ' : 'Sessions are matched by routine and date after each sync. ',
    link(ctx, 'Open Programs', '#programs')));
  return section;
}

function statsRow(ctx, analysis) {
  const stats = ctx.node('div', 'stat-grid');
  for (const { label, value, note } of resultStats(analysis, ctx.format.formatDuration)) stats.append(ctx.statCard(label, value, { suffix: note }));
  return stats;
}

/* ------------------------------------------------------------------ findings */

const TONES = {
  good: { title: 'What went well', glyph: '✓' },
  watch: { title: 'Worth a look', glyph: '!' },
  info: { title: 'Good to know', glyph: 'i' },
};

function findingList(ctx, items, tone) {
  const { node, add } = ctx;
  const list = node('ul', 'analysis-findings');
  for (const item of items) {
    add(list, add(node('li', 'analysis-finding'),
      hidden(node('span', `finding-glyph is-${tone}`, TONES[tone].glyph)),
      add(node('div'), node('strong', '', item.title), item.detail ? node('p', '', item.detail) : null)));
  }
  return list;
}

function findingsPanel(ctx, analysis) {
  const { node, add } = ctx;
  const groups = Object.keys(TONES)
    .map((tone) => [tone, (analysis.findings || []).filter((item) => item.tone === tone)])
    .filter(([, items]) => items.length);
  if (!groups.length) return null;
  const columns = node('div', 'analysis-columns');
  for (const [tone, items] of groups) add(columns, add(node('div', 'analysis-column'), node('h3', 'label-caps', TONES[tone].title), findingList(ctx, items, tone)));
  return panel(ctx, ctx.panelHeader('What stood out'), columns);
}

/* ---------------------------------------------------------------- attendance */

function dayCell(ctx, cell) {
  const { node, add } = ctx;
  const box = node('td');
  const slot = node('div', 'attendance-slot');
  if (!cell.sessions.length) {
    const mark = node('span', `attendance-mark is-${cell.state}`);
    mark.title = cell.label;
    add(slot, mark, node('span', 'sr-only', cell.label));
  }
  for (const session of cell.sessions) {
    const open = openSession(ctx, session.id);
    const mark = node(open ? 'button' : 'span', `attendance-mark is-${session.extra ? 'extra' : cell.state}`);
    mark.title = session.label;
    if (open) {
      mark.type = 'button';
      mark.setAttribute('aria-label', `${session.label}. Open session`);
      mark.addEventListener('click', open);
    } else mark.append(node('span', 'sr-only', session.label));
    slot.append(mark);
  }
  return add(box, slot);
}

function setsCell(ctx, week) {
  const { node, add } = ctx;
  const { formatNumber } = ctx.format;
  const column = hidden(node('div', 'week-bar'));
  const fill = node('span', week.current ? 'week-bar-fill is-partial' : 'week-bar-fill');
  fill.style.height = `${week.fill}%`;
  column.append(fill);
  if (week.mark != null) {
    const mark = node('span', 'week-bar-plan');
    mark.style.bottom = `${week.mark}%`;
    column.append(mark);
  }
  const cell = node('td');
  cell.title = week.label;
  return add(cell, column, hidden(node('span', 'week-bar-value', week.value == null ? '' : formatNumber(week.value))), node('span', 'sr-only', week.label));
}

function attendancePanel(ctx, analysis) {
  const { node, add } = ctx;
  const grid = attendanceGrid(analysis);
  if (!grid.weeks.length || !grid.rows.length) return null;
  const element = node('table', grid.weeks.length > 10 ? 'attendance-table is-long' : 'attendance-table');
  const head = add(node('tr'), node('td'));
  let currentHead = null;
  for (const week of grid.weeks) {
    const cell = node('th', week.current ? 'is-current' : '', week.label);
    cell.scope = 'col';
    cell.title = `${week.name}: ${week.range}`;
    cell.setAttribute('aria-label', `${week.name}, ${week.range}${week.current ? ', this week' : ''}`);
    if (week.current) currentHead = cell;
    head.append(cell);
  }
  const body = node('tbody');
  for (const row of grid.rows) {
    const name = node('th');
    name.scope = 'row';
    name.title = row.title;
    add(name, node('strong', '', row.label), row.title ? node('span', 'attendance-routine', row.title) : null,
      row.missing ? node('span', 'attendance-count', ctx.format.MISSING_ROUTINE) : null, node('span', 'attendance-count', row.summary));
    add(body, add(node('tr'), name, row.cells.map((cell) => dayCell(ctx, cell))));
  }
  const setsName = add(node('th'), node('strong', '', 'Working sets'), node('span', 'attendance-count', 'a week, all days'));
  setsName.scope = 'row';
  add(body, add(node('tr', 'attendance-sets'), setsName, grid.sets.map((week) => setsCell(ctx, week))));
  add(element, node('caption', 'sr-only', 'Sessions by program week and day'), add(node('thead'), head), body);

  const scroller = add(node('div', 'analysis-scroll attendance-scroll'), element);
  // A focusable region, so the weeks can be scrolled without a pointer.
  scroller.tabIndex = 0;
  scroller.setAttribute('role', 'region');
  scroller.setAttribute('aria-label', 'Sessions by program week and day');
  // A long running program opens on the week the reader is in, not on week 1.
  if (currentHead) requestAnimationFrame(() => {
    const past = currentHead.offsetLeft + currentHead.offsetWidth - scroller.clientWidth;
    if (past > 0) scroller.scrollLeft = past + 8;
  });
  const legend = grid.states.map(([state, label]) => [`attendance-mark is-${state}`, label]);
  if (grid.extras) legend.push(['attendance-mark is-extra', 'Extra session']);
  if (grid.sets.some((week) => week.mark != null)) legend.push(['legend-plan', 'Planned sets']);
  const { totals } = analysis;
  const subtitle = totals.sessionsDue
    ? `${plannedDone(totals)} of ${totals.sessionsDue} sessions due`
    : 'Program weeks across, training days down';
  return panel(ctx, ctx.panelHeader('Attendance', totals.sessions ? `${subtitle} · select a session to open it` : subtitle), add(node('div', 'panel-stack'), scroller, legendRow(ctx, legend)));
}

/* ----------------------------------------------------------------- exercises */

function verdictPill(ctx, exercise) {
  const { label, tone } = verdictCopy(exercise);
  return ctx.node('span', `pill pill--${tone}`, label);
}

/** The change on the shared scale: normal variation shaded, change as a stem and dot. */
function changeStrip(ctx, exercise, scale) {
  const { node, add } = ctx;
  const at = changeGeometry(exercise, scale);
  const strip = hidden(node('span', `change-strip is-${exercise.verdict}`));
  const place = (className, left, right) => {
    const mark = node('span', className);
    mark.style.left = `${left}%`;
    if (right != null) mark.style.width = `${right - left}%`;
    return mark;
  };
  return add(strip,
    place('change-band', at.bandFrom, at.bandTo),
    place('change-zero', at.zero),
    place('change-stem', at.stemFrom, at.stemTo),
    place(at.overflow ? `change-dot is-over-${at.overflow}` : 'change-dot', at.at));
}

function chartPoints(ctx, exercise) {
  const unit = unitOf(ctx);
  const { convertKg, formatDay } = ctx.format;
  const loaded = exercise.kind === 'load';
  return seriesRuns(exercise.series).map((run) => run.map((point) => ({
    date: point.date,
    value: loaded ? convertKg(point.performance, unit) : point.performance,
    muted: exercise.verdict !== 'not_comparable' && exercise.marginPct != null && point.scored === false,
    text: `${formatDay(point.date)}, week ${point.week}: ${setText(point, unit)}`,
  })));
}

/** What the y-axis measures. The index is only called a 1RM where that holds. */
function measureName(exercise, unit) {
  if (exercise.kind === 'reps') return 'Most reps in one set';
  if (exercise.kind === 'time') return 'Longest set (s)';
  const estimate = [exercise.start, exercise.end, exercise.best].some((set) => set?.e1rmKg != null);
  return estimate ? `Estimated 1RM (${unit})` : `Best set, load and reps combined (${unit})`;
}

function exerciseChart(ctx, analysis, exercise, runs) {
  const { node } = ctx;
  const unit = unitOf(ctx);
  const loaded = exercise.kind === 'load';
  const raw = startBand(exercise);
  const scaled = (value) => (loaded ? ctx.format.convertKg(value, unit) : value);
  const suffix = loaded ? ` ${unit}` : exercise.kind === 'time' ? ' s' : ' reps';
  const mount = node('div', 'chart-mount');
  mountChart(mount, ({ compact }) => sessionChart({
    runs,
    compact,
    from: analysis.period.startDate,
    to: chartEnd(analysis),
    band: raw ? { from: scaled(raw.from), to: scaled(raw.to), label: 'Normal variation around the start' } : null,
    best: exercise.best?.date,
    label: `${exercise.title}: ${measureName(exercise, unit)} per session`,
    seriesLabel: measureName(exercise, unit),
    format: (value) => `${ctx.format.formatNumber(value, 1)}${suffix}`,
    hint: runs.length > 1
      ? 'Separate lines are stretches with very different loads, as if on different machines'
      : 'Move across the chart to read a session',
  }));
  return mount;
}

function chartEnd(analysis) {
  const { endDate } = analysis.period;
  return endDate && endDate < analysis.asOf ? endDate : analysis.asOf;
}

function fact(ctx, label, value, note) {
  const { node, add } = ctx;
  return [node('dt', '', label), add(node('dd'), node('strong', '', value), note ? node('span', 'note', note) : null)];
}

/** Every session as text: the chart's table twin, and the way into each session. */
function sessionTable(ctx, exercise) {
  const { node, add } = ctx;
  const { formatDay, formatNumber, plural } = ctx.format;
  const unit = unitOf(ctx);
  const details = node('details', 'analysis-more');
  const chevron = hidden(node('span', 'disclosure-chevron', '›'));
  add(details, add(node('summary'), node('span', '', `All ${plural(exercise.series.length, 'session')}`), chevron));
  const rows = [...exercise.series].reverse().map((point) => {
    const open = openSession(ctx, point.workoutId);
    let date = formatDay(point.date);
    if (open) {
      const control = node('button', 'text-button', date);
      control.type = 'button';
      control.setAttribute('aria-label', `Open session from ${date}`);
      control.addEventListener('click', open);
      date = control;
    }
    return [date, formatNumber(point.week), setText(point, unit), formatNumber(point.sets)];
  });
  return add(details, table(ctx, 'analysis-session-table', ['Date', 'Week', 'Best set', 'Working sets'], rows, `${exercise.title}, every session`));
}

function exerciseDetail(ctx, analysis, exercise) {
  const { node, add } = ctx;
  const { formatDay } = ctx.format;
  const unit = unitOf(ctx);
  const detail = node('div', 'exercise-analysis-detail');
  detail.append(node('p', 'exercise-analysis-reason', verdictReason(exercise)));
  if (!exercise.exposures) return detail;
  // Unscored: a chart or a best from the few sessions that do fit would contradict that.
  const scorable = exercise.verdict !== 'not_scored';
  const runs = scorable ? chartPoints(ctx, exercise) : [];
  const facts = node('dl', 'analysis-facts');
  const { last } = exercise;
  const best = scorable ? exercise.best : null;
  if (last) {
    add(facts, fact(ctx, 'Last session', lastSetsText(last, unit), [
      formatDay(last.date),
      last.range ? `${rangeText({ ...exercise, range: last.range }).toLowerCase()} reps` : '',
    ].filter(Boolean).join(' · ')));
  }
  if (best) add(facts, fact(ctx, 'Best set', setText(best, unit), formatDay(best.date)));
  if (best?.e1rmKg != null) add(facts, fact(ctx, `Best estimated 1RM (${unit})`, ctx.format.formatLoad(best.e1rmKg, unit)));
  add(facts, fact(ctx, 'How often', adherenceText(exercise)));
  const layout = node('div', 'exercise-analysis-layout');
  if (runs.length) layout.append(exerciseChart(ctx, analysis, exercise, runs));
  add(layout, facts);
  return add(detail, layout, exercise.series?.length ? sessionTable(ctx, exercise) : null);
}

function exerciseRow(ctx, analysis, exercise, scale) {
  const { node, add, titleCase } = ctx;
  const unit = unitOf(ctx);
  const row = node('details', scale ? 'exercise-analysis' : 'exercise-analysis is-unscored');
  const summary = node('summary');
  const name = add(node('span', 'exercise-analysis-name'),
    node('strong', '', exercise.title),
    node('span', '', [exercise.muscle ? titleCase(exercise.muscle) : '', adherenceText(exercise)].filter(Boolean).join(' · ')));
  const result = add(node('span', 'exercise-analysis-result'), verdictPill(ctx, exercise));
  const tag = exerciseTag(exercise);
  if (tag) result.append(node('span', 'analysis-tag', tag));
  add(summary, name, result);
  if (scale) {
    const change = node('span', 'exercise-analysis-change');
    add(change,
      add(node('span', 'change-figure'),
        node('strong', '', signedPercent(exercise.changePct)),
        node('span', '', `normal ${marginText(exercise.marginPct)}`)),
      changeStrip(ctx, exercise, scale));
    const from = setText(exercise.start, unit), to = setText(exercise.end, unit);
    add(summary, change, add(node('span', 'exercise-analysis-sets'),
      node('span', '', from), hidden(node('span', '', ' →')), node('span', 'sr-only', ' to'),
      // The one place this pair may wrap, so a long load never runs into the trend.
      document.createTextNode(' '), node('strong', '', to)));
  } else {
    add(summary, node('span', 'exercise-analysis-sets', exercise.last ? lastSetsText(exercise.last, unit) : ''));
  }
  const spark = node('span', 'exercise-analysis-spark');
  const runs = chartPoints(ctx, exercise);
  if (runs.length) spark.append(sparkline({ runs, from: analysis.period.startDate, to: chartEnd(analysis) }));
  add(summary, spark, hidden(node('span', 'disclosure-chevron', '›')));
  row.append(summary);
  // Drawn on first open: a program has dozens of lifts and the chart measures its container.
  row.addEventListener('toggle', () => { if (row.open && row.childElementCount === 1) row.append(exerciseDetail(ctx, analysis, exercise)); });
  return row;
}

function scaleHeader(ctx, scale) {
  const { node, add } = ctx;
  const axis = node('span', 'change-axis');
  for (const value of scale.ticks) {
    const tick = node('span', '', signedPercent(value));
    tick.style.left = `${scalePosition(value, scale)}%`;
    axis.append(tick);
  }
  return hidden(add(node('div', 'exercise-analysis-head'),
    node('span', '', 'Exercise'), node('span', '', 'Result'),
    add(node('span', 'change-head'), node('span', '', 'Change'), axis),
    node('span', '', 'First to latest'), node('span', '', 'Trend'), node('span')));
}

function exercisesPanel(ctx, analysis) {
  const { node, add } = ctx;
  const { plural } = ctx.format;
  const { judged, rest } = splitExercises(analysis.exercises);
  if (!judged.length && !rest.some((exercise) => exercise.exposures)) return null;
  const stack = node('div', 'panel-stack');
  if (judged.length) {
    const scale = changeScale(judged);
    const list = add(node('div', 'exercise-analysis-list'), scaleHeader(ctx, scale));
    for (const exercise of judged) list.append(exerciseRow(ctx, analysis, exercise, scale));
    add(stack, list, legendRow(ctx, [
      ['legend-range', 'Normal variation for that exercise'],
      ['legend-change', 'Last three sessions against the first three'],
    ]));
  }
  if (rest.length) {
    const fold = node('details', 'analysis-more analysis-rest');
    fold.open = !judged.length;
    const title = judged.length ? `${plural(rest.length, 'more exercise')} without a verdict` : `${plural(rest.length, 'exercise')}, no verdicts yet`;
    add(fold, add(node('summary'), node('span', '', title), node('span', 'note', restSummary(rest)), hidden(node('span', 'disclosure-chevron', '›'))));
    const list = node('div', 'exercise-analysis-list');
    for (const exercise of rest) list.append(exerciseRow(ctx, analysis, exercise, null));
    stack.append(add(fold, list));
  }
  const subtitle = judged.length
    ? 'A gain counts only when it is larger than the exercise’s normal ups and downs · open a row for the full chart'
    : 'An exercise needs six sessions before a change can be told from normal ups and downs';
  return panel(ctx, ctx.panelHeader('Exercise progress', subtitle), stack);
}

/* ------------------------------------------------------------------- muscles */

function musclesPanel(ctx, analysis) {
  const { node, add } = ctx;
  const rows = muscleRows(analysis.muscles);
  if (!rows.length) return null;
  const averaged = rows.some((row) => row.actual != null);
  const list = node('div', 'muscle-volume-list');
  for (const row of rows) {
    const track = hidden(node('div', 'volume-track'));
    const fill = node('span', 'volume-fill');
    fill.style.width = `${row.fill}%`;
    track.append(fill);
    if (row.mark != null) {
      const mark = node('span', 'volume-plan');
      mark.style.left = `${row.mark}%`;
      track.append(mark);
    }
    const strip = hidden(node('div', 'volume-weeks'));
    for (const week of row.weekly) {
      const bar = node('span', 'volume-week');
      bar.title = week.label;
      const level = node('i');
      level.style.height = `${week.height}%`;
      bar.append(level);
      strip.append(bar);
    }
    if (row.weeklyMark != null && row.weekly.length) {
      const mark = node('span', 'volume-weeks-plan');
      mark.style.bottom = `${row.weeklyMark}%`;
      strip.append(mark);
    }
    add(list, add(node('div', 'muscle-volume-row'),
      node('strong', 'muscle-volume-name', row.label), track,
      node('span', 'muscle-volume-figure', row.figure),
      row.weekly.length ? strip : null,
      row.weekly.length ? node('span', 'sr-only', row.weekly.map((week) => week.label).join(', ')) : null));
  }
  const legend = [];
  if (averaged) legend.push(['legend-bar', 'Average sets in a finished week']);
  if (rows.some((row) => row.weekly.length)) legend.push(['legend-week', 'Sets in each week']);
  if (rows.some((row) => row.mark != null)) legend.push(['legend-plan', 'Planned']);
  return panel(ctx,
    ctx.panelHeader('Weekly sets by muscle', averaged ? 'Average against plan, then week by week' : 'Planned sets a week · averages start after the first finished week'),
    add(node('div', 'panel-stack'), list, legendRow(ctx, legend),
      node('p', 'note', 'A set counts as one for the main muscle and as half for each muscle that assists.')));
}

/* ------------------------------------------------------------------ recovery */

function recoveryPanel(ctx, analysis) {
  const { node, add } = ctx;
  const { MISSING, convertKg, formatDay, formatDuration, formatNumber } = ctx.format;
  const { metrics = [], bodyWeight = null, windowDays } = analysis.recovery || {};
  const rows = metrics
    .filter((metric) => [metric.before, metric.start, metric.end].some((value) => value != null))
    .map((metric) => {
      const minutes = metric.unit === 'min';
      const show = (value) => (value == null ? MISSING : minutes ? formatDuration(value) : formatNumber(value));
      return [minutes ? metric.label : `${metric.label} (${metric.unit})`, show(metric.before), show(metric.start), show(metric.end)];
    });
  if (bodyWeight) {
    const unit = unitOf(ctx);
    const show = (kg) => formatNumber(convertKg(kg, unit), 1);
    rows.push([`Body weight (${unit})`, MISSING, show(bodyWeight.startKg), show(bodyWeight.endKg)]);
  }
  if (!rows.length) return null;
  const notes = ['Median values, shown as context. They do not say what caused a change.'];
  if (bodyWeight) notes.push(`Body weight uses the first and last readings, ${formatDay(bodyWeight.startDate)} and ${formatDay(bodyWeight.endDate)}.`);
  return panel(ctx, ctx.panelHeader('Recovery context', 'How sleep and heart readings compared across the program'),
    add(node('div', 'panel-stack'),
      table(ctx, '', ['Reading', '28 days before', `First ${windowDays} days`, `Last ${windowDays} days`], rows, 'Recovery readings'),
      node('p', 'note', notes.join(' '))));
}

/* ---------------------------------------------------------------------- next */

function nextPanel(ctx, analysis) {
  const { node, add } = ctx;
  const { considerations = [], carryOver = [] } = analysis.next || {};
  if (!considerations.length && !carryOver.length) return null;
  const unit = unitOf(ctx);
  const stack = node('div', 'panel-stack');
  if (considerations.length) {
    const list = node('ul', 'analysis-advice');
    for (const item of considerations) add(list, add(node('li'), node('strong', '', item.title), item.detail ? node('p', '', item.detail) : null));
    stack.append(list);
  }
  if (carryOver.length) {
    const rows = carryOver.map((item) => [
      item.title, startingSets(item, unit), rangeText(item),
    ]);
    add(stack, add(node('div', 'analysis-column'),
      node('h3', 'label-caps', 'Starting points'),
      node('p', 'note', 'Your heaviest working sets from the last session with each exercise.'),
      table(ctx, 'analysis-next-table', ['Exercise', `Heaviest sets (${unit})`, 'Planned reps'], rows, 'Starting points')));
  }
  const active = analysis.status === 'active';
  return panel(ctx, ctx.panelHeader(active ? 'What to adjust' : 'For your next program', 'Options to consider, based on this program only'), stack);
}

/* ---------------------------------------------------------------------- plan */

/** Before the first session there is only the plan to show. */
function planPanel(ctx, analysis) {
  const { node, add } = ctx;
  const { plural } = ctx.format;
  const days = analysis.plan?.days || [];
  if (!days.length) return null;
  const list = node('ol', 'analysis-plan');
  for (const day of days) {
    add(list, add(node('li'),
      node('strong', '', day.label),
      node('span', 'note', day.missing ? ctx.format.MISSING_ROUTINE : `${day.title} · ${plural(day.exercises?.length || 0, 'exercise')} · ${plural(day.sets || 0, 'working set')}`)));
  }
  const planned = analysis.totals.sessionsPlanned;
  return panel(ctx, ctx.panelHeader('The plan', planned ? `${plural(planned, 'session')} over ${plural(analysis.period.durationWeeks, 'week')}` : plural(days.length, 'training day')), list);
}

function methodPanel(ctx, analysis, updatedAt) {
  const { node, add } = ctx;
  const details = node('details', 'analysis-more');
  add(details, add(node('summary'), node('span', '', 'How this is worked out'), hidden(node('span', 'disclosure-chevron', '›'))));
  const list = node('ul', 'analysis-assumptions');
  for (const text of analysis.assumptions || []) list.append(node('li', '', text));
  add(details, list.childElementCount ? list : null,
    updatedAt ? node('p', 'note', `Last changed ${ctx.format.formatDateTime(updatedAt)}. Refreshes after every sync and program edit.`) : null);
  return panel(ctx, details);
}

/* ------------------------------------------------------------------ the view */

function analysisBody(ctx, { analysis, updatedAt }) {
  const started = analysis.totals.sessions > 0;
  // Before the first session the headline says so, and the plan is all there is.
  if (!started) {
    return [
      resultPanel(ctx, analysis),
      analysis.status === 'upcoming' || analysis.basis === 'unscheduled' ? null : attendancePanel(ctx, analysis),
      planPanel(ctx, analysis),
      musclesPanel(ctx, analysis),
      methodPanel(ctx, analysis, updatedAt),
    ].filter(Boolean);
  }
  return [
    resultPanel(ctx, analysis),
    statsRow(ctx, analysis),
    findingsPanel(ctx, analysis),
    attendancePanel(ctx, analysis),
    exercisesPanel(ctx, analysis),
    musclesPanel(ctx, analysis),
    recoveryPanel(ctx, analysis),
    nextPanel(ctx, analysis),
    methodPanel(ctx, analysis, updatedAt),
  ].filter(Boolean);
}

function programPicker(ctx, id) {
  const options = orderPrograms(ctx.state.programs)
    .map((program) => ({ value: program.id, label: `${program.title} · ${ctx.titleCase(program.status)}` }));
  const picker = ctx.field('Program', { options, value: id });
  picker.classList.add('analysis-picker');
  picker.control.addEventListener('change', () => {
    refocusPicker = true;
    location.hash = programHash(picker.control.value);
  });
  if (refocusPicker) {
    refocusPicker = false;
    queueMicrotask(() => picker.control.focus({ preventScroll: true }));
  }
  return picker;
}

export function renderProgramAnalysis(ctx) {
  const { node, add } = ctx;
  const view = node('section', 'view section-page program-analysis-view');
  const requested = requestedProgramId(location.hash);
  const id = resolveProgramId(ctx.state.programs, requested);
  const title = ['Workout', 'Program analysis', 'How a training block went: attendance, progress per exercise, and what to take into the next one.'];
  if (!id) {
    return add(view, ctx.heading(...title), ctx.emptyState({
      title: 'No programs yet',
      copy: 'Create a program from your routines, and its analysis builds up here as you train.',
      icon: '◫',
      action: link(ctx, 'Open Programs', '#programs', 'button secondary'),
    }));
  }
  // The address always names the program on screen, so it can be bookmarked.
  if (id !== requested) history.replaceState(null, '', programHash(id));
  const body = node('div', 'panel-stack');
  add(view, ctx.heading(...title, programPicker(ctx, id)), body);
  loadBody(ctx, {
    view,
    body,
    fill: (data) => body.replaceChildren(...analysisBody(ctx, data)),
    cached: () => cache.get(cacheKey(ctx, id)) || null,
    load: () => loadAnalysis(ctx, id),
    loadingCopy: 'Working out your program…',
    failTitle: 'Couldn’t load the analysis',
  });
  return view;
}
