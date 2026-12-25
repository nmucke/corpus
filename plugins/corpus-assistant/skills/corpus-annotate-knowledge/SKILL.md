---
name: corpus-annotate-knowledge
description: Fill in a saved knowledge source in Corpus when the user asks — write or revise its summary, apply tags and topics, correct its metadata, or save a new source they hand you.
---

Use this only when the user asks you to fill in, summarise, tag, tidy or save a source. Never annotate the library on your own initiative, and never touch a source the user did not name or clearly point at.

1. **Find the source.** If the user gave an id, use it. Otherwise call `corpus_search_knowledge` with the title, creator or link they mentioned and confirm the match by title. If several match, ask which one. If none match and the user gave a link or title, save it first with `corpus_add_knowledge_source`, then continue.
2. **Read what is there.** Call `corpus_get_knowledge_source` for the `summary` section, then the `content` section when `hasContent` is true, paging with `textOffset` until `nextOffset` is null. Say what you are working from: the stored text, the existing summary, text the user pasted in chat, or a page you read yourself if your client lets you. Do not invent what a source says. If there is nothing to work from, say so and ask the user to paste the text in chat or under **Full text** in Corpus; you may store text they paste in chat with `corpus_save_knowledge_content`.
3. **Write the summary.** Three to eight sentences, or a short Markdown bullet list, in plain language: the source's main claims, the evidence or reasoning it gives, and any practical guidance it offers, attributed to the source ("the author argues", "the study found"). No advice of your own, no medical claims, no filler. Keep it under 2000 characters unless the user asks for more.
4. **Apply tags and topics.** Three to eight lowercase tags naming concrete subjects (`creatine`, `rpe`, `sleep-debt`), reusing tags you saw on similar sources in the search results so the library stays consistent. Pick topics from the fixed list: training, nutrition, supplements, recovery, mobility, injury, mindset, health. Tags are added to the existing ones unless the user asks you to replace them (`replaceTags: true`).
5. **Correct metadata only when sure.** Fill in `creator`, `published_on`, `duration_minutes` or `kind` when the source states them; leave a field alone when you are guessing.
6. **Write once.** Call `corpus_annotate_knowledge_source` with only the fields you are filling in. If it answers that the user wrote the summary, ask before retrying with `overwriteSummary: true`. Never send notes, rating or status; those belong to the user.
7. **Report.** Tell the user which fields you wrote and that the summary shows as a draft in Corpus until they edit it.
