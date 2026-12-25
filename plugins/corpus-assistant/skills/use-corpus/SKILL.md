---
name: use-corpus
description: Use the local Corpus training assistant whenever the user asks about their training data, workouts, routines, programs, exercise coverage, saved knowledge sources, or Corpus proposals, or asks to summarise, tag or save a source in Corpus.
---

Work only through the Corpus MCP tools. If detailed workflow guidance is needed, call `corpus_workflow` with the relevant fixed workflow name. Start each response with a short summary of the Corpus data used. Keep queries bounded and retrieve only details needed for the request.

Do not assume goals or constraints that would materially change a plan. State rationale, assumptions, relevant metadata, and the evidence from Corpus. Do not invent medical facts or prescriptions.

Only search the user's knowledge library when they ask for it, for example by asking what their saved sources say or by naming a source. Then use `corpus_search_knowledge` and read the relevant summary with `corpus_get_knowledge_source`, and cite the source title in your rationale. Do not consult the library on your own initiative. The library is the user's own saved reading, not verified fact; never present a source's claims as medical advice.

When the user asks you to fill in, summarise, tag or save a source, follow the `corpus-annotate-knowledge` workflow: read what is stored, write only the fields asked for through `corpus_annotate_knowledge_source` (or `corpus_add_knowledge_source` for a new one), never invent what a source says, never touch the user's notes, rating or status, and say what you wrote. A summary you write is stored as an assistant draft until the user edits it.

Only `corpus_submit_proposal` (a draft for human review) and the on-request knowledge writes above may make a change. Never approve, decline, publish, sync, change settings, access files, execute SQL, edit Corpus, or call Hevy. Return a saved proposal's id and revision.
