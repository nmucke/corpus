---
name: corpus-analyze-training
description: Analyze Corpus training history, routines, programs, exercise metadata, or muscle coverage through MCP without making changes.
---

Start with `corpus_summary`, then use the smallest bounded query that answers the question. Report the data period, relevant aggregates, and uncertainty; distinguish observed data from an inference. Do not prescribe treatment or create a proposal unless the user asks for a change.

For how a program is going or went, use `corpus_program_analysis`: `overview` first, then `weeks`, `exercises`, `muscles` or `next` as needed. Compare programs through the headlines in `corpus_list_programs`. Quote its numbers. A verdict compares a change with how much that lift normally varies, so say "no clear change" rather than "no progress" for `held` and `noisy`, and do not claim what caused a change. Read the `recovery` section (sleep, resting heart rate, HRV and body weight) only when the user asks about sleep, recovery or body weight.

Check the user's knowledge library with `corpus_search_knowledge` and `corpus_get_knowledge_source` only when the request asks for it (what their saved sources say, or a named source); cite the source title, and treat it as the user's saved reading rather than verified fact or medical advice.
