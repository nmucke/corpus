---
name: corpus-design-program
description: Draft a reviewable Corpus multi-day training program proposal using existing or proposed routines.
---

Use Corpus summaries and bounded routine/program detail to ground the program. Clarify the goal, days available, duration, equipment, and constraints when missing. Include schedule rationale and assumptions, use routine keys for routines proposed in the same draft, and submit for review. Return the proposal id and revision only after it is saved.

Before drafting, find earlier programs with `corpus_list_programs` and read the most relevant ones with `corpus_program_analysis`: `overview`, then `exercises` and `next`. Build on what they show: plan for the frequency actually kept, reconsider exercises that were repeatedly skipped, change something for stalled lifts, and take starting loads from `next`. Cite the numbers in the rationale. Verdicts are measured against each lift's normal variation, and one block is weak evidence, so offer these as reasons to discuss and let the user's stated goals decide. Read the `recovery` section (sleep, resting heart rate, HRV and body weight) only when the user asks about sleep, recovery or body weight.

A valid new program has `{ key, program: { title, description, start_date, duration_weeks, days } }`. Every day has `label` and exactly one of `routineId` or a same-draft `routineKey`; dates and duration are both null or a real `YYYY-MM-DD` plus 1–52 weeks.
