# Program analysis

`#program-analysis` (Workout › Program analysis) answers three questions about one program, whether
it is still running or finished: did I do what was planned, did I get stronger, and what should the
next program take from this one. The same analysis is stored in SQLite and served to the training
assistant, so a new program can start from what the last one showed.

Everything is computed on the laptop from synced sessions, by fixed rules. No AI model is involved.

## Pieces

| File | Role |
| --- | --- |
| `server/program-progress.js` | Pure statistics for one exercise: per-session performance, noise margin, verdict. |
| `server/program-analysis.js` | Pure assembly: plan snapshot, attendance, exercises, muscles, recovery, findings. |
| `server/service.js` | Loads inputs, stores the result, refreshes it after writes. |
| `public/program-analysis.js` | The view: builds the sections and mounts the charts. |
| `public/program-analysis-model.js` | The view's pure logic: program order, wording, percent scale, attendance grid. No DOM. |

```js
buildPlan(program, routines, exerciseTemplates, now, previousPlan) // -> plan; previousPlan is optional
analyzeProgram({ program, plan, workouts, exerciseTemplates, dailyMetrics, now }) // -> analysis
ANALYSIS_VERSION                                           // integer, bumped when a rule changes
```

Both functions are pure: no database, no clock except `now`, no locale. `workouts` is the whole
archive of the mode (earlier sessions are needed for "new best"). `dailyMetrics` maps a metric key to
ascending `[{ date, value }]`, and may be empty.

## Which sessions count

A scheduled program uses `matchingPrograms` from `public/program-timeline.js`: the session's routine is
one of the program's days and its local date is inside the block. Future sessions never count.

A program without dates is analysed over every past session that used one of its routines, in
seven-day weeks counted from the first such session through today. It has no due sessions, so
`basis` is `"unscheduled"`, and these are `null`: `endDate`, `durationWeeks`, `totalDays`, `sessionsDue`,
`sessionsPlanned`, `attendancePct`, each week's `planned` and `setsPlanned`, and each day's `due`. A day not
done in a week is `none`, never `missed`.

A completed program is read as it stood on its last day: `asOf` is its end date and ages such as
`daysSinceBest` are counted to it, so its result does not change as time passes.

**Resistance exercises** are the ones counted as sets and scored. An exercise is conditioning or
mobility, and is left out of set counts, verdicts, skips and swaps, when its template's primary muscle
is cardio, when its type measures distance, steps or floors (except `short_distance_weight`), or when
its type is `duration` and its primary muscle is not on the muscle map (stretching, warm-ups). An
exercise with no template is treated as resistance work with no muscle target. Warm-up sets never count.

## Attendance

One pass through the program's days is one week for up to seven days, and two weeks for 8–14 days
(`plan.cycleWeeks`). `plan.sessionsPerWeek` is `days ÷ cycleWeeks`. Corpus stores no weekly frequency,
so this is an assumption and is stated on the page.

- **Due** = planned sessions in finished program weeks, plus the current week's sessions already done
  (never more than planned for that week). An unfinished week can therefore never count as missed.
- **Percentage** = done ÷ due, capped at 100, rounded.
- Sessions are placed on program days within their week by routine, in day order. A further session of
  the same routine in that week is `extra` on that day. `totals.sessions` includes extras and
  `totals.extraSessions` counts them, so done is `sessions − extraSessions`.
- In a **two-week cycle** days belong to the cycle, not to a week. Nothing is due or missed until the cycle
  ends; an undone day shows in the cycle's last week and is `none` in the other. `planned` is split over the
  two weeks (nine days: five, then four). A block with an odd number of weeks ends in half a cycle, which
  asks for the first week's share only.
- **Sessions a week** (`totals.sessionsPerWeek`, `next.sessionsPerWeek`, `pace`) counts planned sessions done in
  finished weeks. Extras are left out, because repeating one day does not make up for another. A program
  without dates counts every session.
- A session is **short** when it has fewer than 70% of the planned resistance working sets. Swapped-in
  exercises count toward the total; extra sessions are not judged.

## Exercise verdicts

One **exposure** is one matched session containing the exercise (repeat entries in a session are merged).

| `kind` | Used for | Performance per exposure |
| --- | --- | --- |
| `load` | external load on most exposures | best `load × (1 + reps ÷ 30)` (Epley; one rep = the load) over working sets of 1–20 reps, drop sets excluded |
| `reps` | `reps_only`, or no load recorded | most reps in one working set |
| `time` | `duration` types | longest working set |
| `other` | assisted, carries, bodyweight with added weight, unknown or missing template | not scored |

Added weight on a bodyweight exercise is only part of what is lifted, so its percentage change would
overstate progress; without added weight such an exercise is scored on `reps`.

The Epley value is a within-exercise index. It is shown as an estimated 1RM only when the exercise's
median best-set reps are 10 or fewer, because the formula is unreliable above that; it is never compared
between exercises.

**Different machines.** Stack numbers differ between machines. For exercises whose equipment is
`machine` (Hevy files cables there too), a change in top load of at least 20% **and** 5 kg between
consecutive exposures is a jump. A jump down splits the series. A jump up splits it only when it is 50% or
more, or when the series also holds a jump down: coarse stacks make honest progress come in large steps.
The verdict uses the longest run when it has at least 6
exposures and 70% of all scored exposures (`comparable: "partial"`); otherwise the verdict is
`not_comparable`. `series[].scored` marks the exposures the verdict rests on.

**Change** is the median of the last three exposures against the median of the first three. It needs six
scored exposures; with fewer the verdict is `too_few` or `not_scored`.

**Margin** is how much the exercise normally wobbles: `max(3%, 1.6 × s)`, where `s` is 1.4826 × the
median absolute residual, in percent, around a Theil–Sen line. Below eight exposures `s` is at least
4.2%, the median test–retest variation of a tested 1RM. For `reps` and `time` the margin is at least 10%,
and a `reps` change must also be at least two reps.

| `verdict` | Condition |
| --- | --- |
| `progressed` / `regressed` | change is at or beyond the margin and the Theil–Sen slope does not point the other way |
| `noisy` | the margin is above 10% and the change is inside it |
| `held` | anything else with enough exposures |
| `too_few` | fewer than six exposures, all told |
| `not_comparable` | loads look like different machines |
| `not_scored` | `kind` is `other`, or six or more exposures but fewer than six with a set that can be scored (always above 20 reps, for example) |

A slope of exactly zero does not block a verdict: a long flat stretch before a clear jump has a zero median
slope.

`stalled` is true when the comparable run has at least six exposures and its best performance is at least
six exposures and 28 days old. It is described as "no new best in N sessions", never as a plateau.

**New best** compares the best performance in the program with everything logged earlier for the same
exercise. It is `null` with fewer than three exposures in the program, without earlier history, when the
exercise is not scored or its loads are not comparable, and when a machine's latest earlier load looks like a different machine.

## Planned against performed

For each planned resistance exercise, every completed session of its routine is an opportunity:
`performed`; `swapped`, when it is absent but the session holds an unplanned resistance exercise with the
same primary muscle (each used once); or `skipped`. The program's plan is the saved routine, and a routine
edited in Hevy mid-program changes it, so these counts describe the routine as last captured.

## Weekly sets per muscle

A working set counts 1 for the primary muscle and 0.5 for each secondary muscle ("fractional" sets);
`direct` counts primary only. Actual averages divide by finished program weeks, including empty ones;
with no finished week they are `null`. Planned values come from one week of the plan. Only muscles on the
muscle map are listed.

## Recovery context

For sleep, resting heart rate and HRV: the median over the first and the last `w` days of the elapsed
program and over the 28 days before it, where `w` is 28, or half the elapsed days when that is shorter.
A median needs readings on at least half of its days (`before`: at least 10 days), else `null`; `start` and
`end` also need `w` to be at least seven days. Body weight needs four readings in total and compares the
medians of the first and last three, or two when there are only four or five, so the ends never overlap.
This is context: the page never claims that one thing caused another.

## Payload

The values below are invented.

All loads are kilograms, percentages are numbers in percent (`18.2`), dates are local `YYYY-MM-DD`.
Text fields never contain a load, so the page can keep loads in the user's unit.

```jsonc
{
  "version": 1,
  "programId": "…", "title": "…",
  "status": "active",              // unscheduled | upcoming | active | completed
  "basis": "scheduled",            // scheduled | unscheduled
  "asOf": "2026-03-18",
  "period": { "startDate": "…", "endDate": "…", "durationWeeks": 10, "currentWeek": 7, "finishedWeeks": 6, "elapsedDays": 45, "totalDays": 70 },
  "plan": {
    "key": "…",                    // hash of routine ids in day order and dates; a new key means a new plan
    "capturedAt": "ISO", "cycleWeeks": 1, "sessionsPerWeek": 4,
    "days": [{ "index": 0, "label": "…", "routineId": "…", "title": "…", "missing": false, "kept": false, "sets": 18,
      "exercises": [{ "templateId": "…", "title": "…", "position": 0, "sets": 3, "repMin": 6, "repMax": 8, "muscle": "quadriceps" }] }]
  },
  "verdict": { "headline": "…", "detail": "…" },
  "totals": {
    "sessions": 24, "extraSessions": 0, "sessionsDue": 26, "sessionsPlanned": 40, "attendancePct": 92,
    "sessionsPerWeek": 3.7,        // planned sessions done in finished weeks ÷ finished weeks
    "sets": 360, "setsPlannedInSessions": 400, "setCompletionPct": 90, "shortSessions": 2,
    "minutes": 1200, "medianMinutes": 50, "volumeKg": 100000, "otherSessions": 1,
    "lifts": { "progressed": 0, "held": 0, "regressed": 0, "noisy": 0, "too_few": 0, "not_comparable": 0, "not_scored": 0 },
    "liftsJudged": 0,              // progressed + held + regressed + noisy
    "medianChangePct": 12.5,       // over judged lifts of kind load, null under 3
    "newBests": 0
  },
  "weeks": [{
    "week": 1, "startDate": "…", "endDate": "…", "state": "finished",   // finished | current | upcoming
    "sessions": 3, "planned": 3, "sets": 54, "setsPlanned": 60, "volumeKg": 0, "minutes": 0,
    "days": [{ "dayIndex": 0, "state": "done", "extra": 0, "workoutIds": ["…"], "date": "…", "sets": 18, "setsPlanned": 21 }]
    // day state: done | short | missed | open (current week, not done yet) | upcoming | none (no fixed week)
  }],
  "days": [{ "dayIndex": 0, "label": "…", "routineId": "…", "title": "…", "done": 6, "due": 7, "medianMinutes": 50 }],
  "exercises": [{
    "templateId": "…", "title": "…", "muscle": "chest", "equipment": "barbell", "kind": "load",
    "planned": true,
    "adherence": { "opportunities": 10, "performed": 8, "swapped": 1, "skipped": 1 },   // null when unplanned
    "exposures": 8, "verdict": "progressed", "comparable": "full",                       // full | partial | none
    "changePct": 12.5, "marginPct": 5, "slopePctPerWeek": 2.1,
    "start": { "loadKg": 40, "reps": 6, "seconds": null, "e1rmKg": 48 },   // the set with the median performance of the first three exposures
    "end":   { "loadKg": 45, "reps": 6, "seconds": null, "e1rmKg": 54 },
    "best":  { "date": "…", "loadKg": 45, "reps": 8, "seconds": null, "e1rmKg": 57 },
    "newBest": true, "stalled": false, "sessionsSinceBest": 0, "daysSinceBest": 2,
    "last": { "date": "…", "sets": 3, "loadKg": 45, "reps": [8, 8, 8], "seconds": null, "range": "top" }, // range: below | within | top | null
    "repMin": 6, "repMax": 8,
    "series": [{ "date": "…", "week": 1, "workoutId": "…", "loadKg": 40, "reps": 6, "seconds": null, "performance": 48, "sets": 3, "run": 0, "scored": true }]
  }],
  "muscles": [{ "id": "chest", "label": "Chest", "planned": 9, "actual": 7.4, "plannedDirect": 6, "actualDirect": 5.1, "weekly": [9, 9, 6] }], // weekly: fractional, one per started week
  "recovery": {
    "windowDays": 22,
    "metrics": [{ "key": "sleep_minutes", "label": "Sleep", "unit": "min", "before": 430, "start": 440, "end": 425, "days": 40 }],
    "bodyWeight": { "startKg": 70, "endKg": 71, "startDate": "…", "endDate": "…", "readings": 8 }   // or null
  },
  "gaps": [{ "startDate": "…", "endDate": "…", "weeks": 1, "otherSessions": 0 }],   // finished weeks with no program session, joined
  "pace": { "firstHalf": 4, "secondHalf": 3.3 },               // counted like sessionsPerWeek; null under 4 finished weeks
  "findings": [{ "code": "…", "tone": "good", "title": "…", "detail": "…" }],              // tone: good | watch | info
  "next": {
    "sessionsPerWeek": 3.7,
    "carryOver": [{ "templateId": "…", "title": "…", "loadKg": 45, "reps": 8, "sets": 3, "repMin": 6, "repMax": 8, "range": "top" }],
    "considerations": [{ "code": "…", "title": "…", "detail": "…" }]
  },
  "assumptions": ["…"]
}
```

`exercises` lists every planned or performed resistance exercise: judged ones first by change
(largest gain first), then the unscored ones by exposures, then planned ones never performed.
`start`, `end`, `changePct`, `marginPct` and `slopePctPerWeek` are `null` when there is no verdict to
support them. `best`, `sessionsSinceBest` and `daysSinceBest` are `null` when nothing comparable was scored,
`last` when the exercise was never performed. `e1rmKg` is `null` under the ten-rep rule above.
`last` describes the sets done at that session's heaviest load, drop sets aside: `reps` and `sets` never include
sets at another load. `last.range` is `top` when all of them reached `repMax`, `below` when their median is under
`repMin`.

### Findings and considerations

Each sentence states its own count or percentage. Findings describe; considerations suggest and are
phrased as options ("Consider …"), because one block is weak evidence. Percentages in sentences are whole
numbers. At most four `good`, five `watch` and three `info` findings, in the order below, so
`lifts_regressed` is never cut off.

| Code | When |
| --- | --- |
| `lifts_progressed` (good) | at least one lift progressed; names up to three with the largest gains |
| `new_bests` (good) | at least one new best |
| `attendance_strong` (good) | at least 6 due and 90% or more done |
| `lifts_regressed` (watch) | any such lift |
| `attendance_low` (watch) | at least 6 due and under 80% done |
| `sessions_short` (watch) | at least 4 sessions and 25% or more of them short; compares set completion in the first and second half of the sessions when it fell by 10 points or more, else gives the overall figure |
| `late_exercises_dropped` (watch) | exercises in the later half of sessions are skipped at least 30% of the time and twice as often as the earlier half, over 4+ sessions |
| `exercises_skipped` (watch) | planned exercises skipped in at least half of 4+ opportunities; names up to three |
| `day_missed_most` (watch) | in finished weeks, one day was missed at least two times more, and at least 20 points more often, than the best-attended day; not when two days tie for most missed |
| `lifts_stalled` (watch) | any such lift |
| `training_gap` (watch) | at least one finished week without a program session; mentions other sessions logged in it |
| `pace_slipped` (watch) | second half at least 0.5 planned sessions a week below the first |
| `muscle_under_plan` (watch) | a muscle with 4+ planned direct sets a week averaging under 70% of it, after 2+ finished weeks of a scheduled program |
| `too_early` (info, active only) | no lift can be judged yet and at least one has too few sessions |
| `week_open` (info, active only) | sessions left this week, or in the running two-week cycle, or all done |
| `loads_not_comparable` (info) | any such lift |

Considerations reuse the same evidence: plan around the frequency actually kept (`frequency`,
only below the planned frequency and never for one session a week), shorten
sessions or move often-skipped exercises earlier (`order`), swap or drop repeatedly skipped exercises
(`dropped_exercises`), change something for stalled lifts (`stalled_lifts`), raise load where the last
session's heaviest sets all reached the top of the rep range (`ready_to_load`), and log different machines as different
exercises (`machine_logging`).

`carryOver` lists planned `load` and `reps` exercises performed in the program's last four weeks, with
`last`: the heaviest load of the latest session, the median reps done at that load, and the number of sets at it.

## Storage

Schema version 10 adds `program_analyses`: one row per program with its mode, analysis version, status,
headline columns, the plan snapshot and the analysis as JSON, and when it last changed. It is a derived
table and can be rebuilt, except for the plan snapshot:

- While a program is upcoming, active or unscheduled, the plan is rebuilt from the current routines on
  every refresh.
- A day whose routine has been deleted keeps the title, sets and exercises from `previousPlan` and gets
  `kept: true`. `missing: true` means there is no plan for the day at all.
- Once it is completed, the stored plan is kept as long as `plan.key` still matches, so reusing or editing
  a routine for the next program does not rewrite the history of the last one. Changing the program's
  routines, their order or its dates builds a new plan. `plan.key` hashes only those, so renaming a day keeps
  the stored plan, and the analysis shows the current day names.
- A program that ended before it was ever analysed gets its plan from the routines as they are at that point.

The row is refreshed after a Hevy or Google Health sync, a saved program, an accepted draft and a
published routine, and whenever it is read; it is written only when the content changed. A failed refresh
after a sync never fails the sync. Rows follow the program's mode and are deleted with the program.

## API and assistant

- `GET /api/programs/:id/analysis` returns `{ analysis, updatedAt }` for the active mode.
- `corpus_program_analysis` returns one bounded section: `overview`, `weeks`, `exercises`, `muscles`,
  `next` or `recovery`. Health data is only in `recovery`, which the assistant reads when the user asks
  about sleep, recovery or body weight. `corpus_list_programs` adds a one-line headline per program, so earlier programs can be compared.
- `programs.md` in the Markdown export carries a short version.

## The page

The program picker sits in the header and is remembered in the address (`#program-analysis/<id>`). The
default is the running program, then the one that ended last, then one without dates, then the next to
start. An unknown id falls back to that default. Sections, in order:

1. **Result** — headline, status and dates, time progress while the program runs, and four stats: sessions
   done, exercises improved, new bests, median session time.
2. **What stood out** — findings side by side: what went well, worth a look, good to know.
3. **Attendance** — weeks across, program days down, with extra sessions and weekly working sets against
   plan. States differ in shape as well as colour. A session opens its details.
4. **Exercise progress** — change per exercise with its margin, start and latest working set, a trend, and
   how often it was done. A row opens the full chart and a table of every session. Exercises without a
   verdict are folded below.
5. **Weekly sets by muscle** — average against plan, and week by week.
6. **Recovery context** — hidden without data.
7. **For your next program** — considerations and starting points, the heaviest working sets of each
   exercise's last session ("What to adjust" while it runs).
8. **How this is worked out** — a fold with the assumptions and when the analysis last changed.

Before the first session the page shows the plan and its weekly sets instead of results.

An unfinished program says "so far", counts only sessions that were due, and never shows a future
session as missed.

## Why these rules

- Change is judged against noise because even a tested 1RM varies: median coefficient of variation 4.2%
  ([Grgic 2020](https://doi.org/10.1186/s40798-020-00260-z)). Rep-based estimates are less accurate above ten
  reps ([Reynolds 2006](https://doi.org/10.1519/R-15304.1)).
- More reps at the same load is progress: adding reps and adding load gave similar results over eight weeks
  ([Plotkin 2022](https://doi.org/10.7717/peerj.14142)).
- Half-counting secondary muscles follows the counting method best supported in
  [Pelland 2026](https://doi.org/10.1007/s40279-025-02344-w).
- There is no benchmark against typical gains, because identical training gives widely different results
  ([Hubal 2005](https://pubmed.ncbi.nlm.nih.gov/15947721/)). Compare with your own earlier programs.
- There is no overall score, no tonnage headline and no claim about effort without recorded RPE. The margin
  formula, the stall rule, the 70% short-session line and the finding thresholds are design choices, not
  published standards.
