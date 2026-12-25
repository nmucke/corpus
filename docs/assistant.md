# Corpus training assistant

The Corpus training assistant is for training analysis and reviewable planning.
It is deliberately separate from the repository's development-agent role. The
repository root `AGENTS.md` governs development; the training-only instructions
and skills are in `assistant/`. Restricted CLI sessions copy them into a
temporary workspace; desktop support packages matching copies as a local app
plugin. They are never placed in global agent-skill directories.

## Use a desktop app

ChatGPT Desktop and desktop-local Claude Cowork can use Corpus without launching
a separate CLI session. Keep the local Corpus server running:

```sh
npm start
```

Run the one-time setup command from this repository:

```sh
npm run assistant:setup
```

It does two local-only things:

1. Prints the Node executable, bridge path, working directory, and environment
   values to enter under **ChatGPT Desktop → Settings → MCP servers → Add
   server**. Choose STDIO, save, and restart ChatGPT. The desktop app and local
   Codex clients share this MCP configuration.
2. Packages `plugins/corpus-assistant/` as
   `data/assistant-apps/corpus-assistant-claude.zip`, with absolute paths for
   this checkout. Upload it from **Claude Desktop → Cowork → Customize →
   Plugins**, then restart Claude Desktop. Re-run setup and replace the plugin
   after moving the repository, changing Node installations, or changing
   `PORT` / `CORPUS_DATA_DIR`.

The app bridge is `server/mcp-local.js`. It obtains the existing bearer
credential from the selected local data directory and loads the training role
from `assistant/AGENTS.md`; the token is not written into the plugin or printed.
The Claude plugin also contains the five scoped workflows. ChatGPT receives the
same top-level behavior through MCP server instructions and can retrieve a
workflow with `corpus_workflow`.

After the one-time setup, only `npm start` is required. Try “Analyze my last
eight weeks of training in Corpus” or “Draft a three-day program for review in
Corpus” in a new desktop chat/task.

This integration is intentionally local-only:

- ChatGPT on the web or mobile does not read the desktop MCP configuration.
- Claude web/mobile and cloud Cowork cannot reach this loopback MCP server; use
  Cowork in Claude Desktop.
- Desktop app sessions are not isolated like the CLI launchers below. The app
  may retain other enabled tools, plugins, or Cowork folder access. Use a
  dedicated session and disable unrelated capabilities when narrow client-side
  scope matters. The Corpus server boundary still rejects every unregistered
  operation and cannot approve, publish, sync, change settings, or call Hevy.

## Use a restricted CLI session

Keep the local Corpus server running in one terminal:

```sh
npm start
```

In a second terminal, from this repository, launch one assistant:

```sh
npm run assistant:codex
# or
npm run assistant:claude
```

Use `npm run assistant:codex -- --check` or
`npm run assistant:claude -- --check` to verify the installed CLI and launch
configuration without starting an AI session. The launcher needs the same
`PORT` and `CORPUS_DATA_DIR` as the server when either has been customized.

Install the current native CLI using OpenAI's
[Codex CLI guide](https://learn.chatgpt.com/docs/codex/cli) or Claude Code's
[quickstart](https://code.claude.com/docs/en/quickstart), then sign in yourself.
Run `codex login` and choose ChatGPT for Codex; start `claude` and follow its
first-run login for Claude Code. Codex's personal ChatGPT login uses subscription
access, while an API-key login is usage billed; the Corpus launcher requires the
ChatGPT path. See OpenAI's
[authentication guide](https://learn.chatgpt.com/docs/auth) and
[pricing guide](https://learn.chatgpt.com/docs/pricing). Claude Code can use a
Claude subscription or Console account; its
[authentication guide](https://code.claude.com/docs/en/authentication) describes
those choices.

Use VS Code's integrated terminal to run these same commands. Corpus does not
configure a Codex or Claude IDE extension.

The launcher preserves each CLI's normal personal login location and makes no
global configuration edits. It copies `assistant/` into an owner-only temporary
workspace, removes it after the session, and supplies a per-installation local
assistant bearer credential only to the MCP bridge.

- Codex is required to use ChatGPT authentication, its read-only sandbox, the
  Corpus MCP server, and no shell, browser, app, plugin, or other MCP tools.
- Claude Code is invoked with `Skill`, `AskUserQuestion`, a strict Corpus MCP
  configuration, and no browser or filesystem tool permissions.

These are restrictions of this launcher and its native CLI session. They are
not a claim of general operating-system isolation or a substitute for protecting
the computer and its accounts.

## What the assistant does

The shared `assistant/AGENTS.md` requires the assistant to begin with a short
data summary, make bounded queries, state rationale, assumptions, metadata, and
evidence, and ask when a material goal or constraint is missing. It must not
invent medical facts or prescriptions. It can submit or revise a proposal, then
returns its proposal id and revision for human review. It searches the user's
knowledge library only when asked to, for example when the user wants to know
what their saved sources say or names a source; it then cites the source by
title in its rationale and treats the library as the user's saved reading
rather than verified fact or medical advice. It never consults the library on
its own initiative. When asked to fill in a source, it follows the
`corpus-annotate-knowledge` workflow and writes only the fields requested.

Before drafting a program or routine it reads how earlier programs went, so the
draft can start from the frequency actually kept, the exercises that were
skipped, the lifts that stalled, and the latest working loads. It cites those
numbers and treats one block as weak evidence. The analysis also has a
`recovery` section with health data; the instructions limit it to requests about
sleep, recovery or body weight. The rules are in
[program-analysis.md](program-analysis.md).

The five scoped skills are:

| Skill | Use |
| --- | --- |
| `corpus-analyze-training` | Analyze training history, routines, programs, or coverage without changing anything. |
| `corpus-design-routine` | Draft a reviewable new or changed routine. |
| `corpus-design-program` | Draft a reviewable multi-day program. |
| `corpus-revise-proposal` | Revise a proposal after feedback, using its next revision. |
| `corpus-annotate-knowledge` | On request, fill in a saved knowledge source: summary, tags, topics, metadata, or save a new one. |

If a native client did not load the copied skill instructions, it can request
one of those exact workflows with `corpus_workflow`. This is a fixed enum of
server-owned skill files, not a path-reading facility.

## Context and MCP contract

`server/mcp.js` is a newline-delimited JSON-RPC stdio MCP server. It supports
MCP lifecycle negotiation through `2025-11-25`, ignores
`notifications/initialized`, accepts at most 256 KB per input message, writes
protocol messages only to stdout, and uses a fixed loopback HTTP origin. It
advertises server-wide training instructions, human-readable tool titles,
read/write and destructive-operation hints, and structured JSON results for
desktop clients. It never calls an AI API. Its bearer POST has a timeout and
refuses redirects.

The bridge is only a client of this local endpoint:

```text
POST /api/assistant/tools/:toolName
Authorization: Bearer <local assistant credential>
Content-Type: application/json

{ "args": { ... } }
```

The server allows only the registered names below, validates unknown arguments,
and returns compact JSON. It never accepts a URL, file path, SQL statement, or
arbitrary service method. Responses target 12 KB; list and detail tools expose
offsets and explicit next-page markers. A large proposal falls back to a compact
index so the assistant can retrieve its relevant current routine or program
before revising.

| Tool | Data or effect |
| --- | --- |
| `corpus_summary`, `corpus_get_profile` | Compact mode, counts, profile, current-program summaries, and recent aggregate. |
| `corpus_search_exercises` | Bounded exercise-template metadata. |
| `corpus_list_routines`, `corpus_get_routine` | Routine summaries and paged exercises/sets with an entity hash. |
| `corpus_list_programs`, `corpus_get_program` | Program summaries with a one-line analysis headline, and paged days with an entity hash. |
| `corpus_program_analysis` | One section of a program's analysis: overview, weeks, exercises, muscles, or starting points for the next program. A separate `recovery` section holds sleep, resting heart rate, HRV and body weight summaries, and is read only when the user asks about them. |
| `corpus_workout_summary` | Date-filtered volume and strength progress aggregates, never raw workout sets. |
| `corpus_muscle_coverage` | Coverage counts for one routine or program from template metadata. |
| `corpus_list_proposals`, `corpus_get_proposal` | Proposal summaries, rationale chunks, or paged proposed routine/program entities with revision and feedback. |
| `corpus_submit_proposal` | Save a draft or requested revision only. |
| `corpus_search_knowledge`, `corpus_get_knowledge_source` | Bounded search of the saved knowledge library and one source with a paged summary, notes, or stored text. |
| `corpus_add_knowledge_source`, `corpus_annotate_knowledge_source`, `corpus_save_knowledge_content` | On request: save a new source, fill in a source's summary (stored as an assistant draft), tags, topics or metadata, or store its full text. Never the user's notes, rating or status. |
| `corpus_workflow` | Return one fixed training skill when the native instruction loader is unavailable. |

There are no tools for approvals, declines, publishing, settings, sync, Hevy
calls, code edits, direct SQL, or arbitrary reads. The knowledge write tools
change the library directly, without a review step, so the instructions limit
them to what the user asked for: the assistant may write a source's summary,
tags, topics, metadata and full text, and a summary it writes is labelled an
assistant draft in Corpus until the user edits it. A summary the user wrote is
replaced only with an explicit `overwriteSummary` flag. Notes, rating and
status are refused by the server. The response context omits
the Hevy API key, local assistant credential, private settings, and raw
workout archive.

## Proposal and publication lifecycle

1. The assistant retrieves a current target and uses its `baseHash` for every
   routine or program it changes. For a routine with more than one detail page,
   it retrieves all needed exercise and set pages; `notesTruncated` means it
   should omit that unchanged note to preserve the original. For a saved draft,
   proposal entity pages use `textOffset` and `textLimit` for long notes or
   descriptions, and `kind: "rationale"` pages long rationales.
2. `corpus_submit_proposal` writes a `draft` and returns only its id, revision,
   status, and title. A repeated request id is idempotent only for the same
   payload.
3. A person reviews the draft in Corpus. They can accept, decline, or request a
   revision. A requested revision must include the current `expectedRevision`.
   Conflicting revisions and stale target hashes are rejected.
4. Acceptance is local and atomic. It creates or updates local routine overlays
   and programs, and it does not call Hevy.
5. For a live accepted local routine, a person separately chooses publish in
   Corpus. The service checks its current imported target when relevant, claims
   a durable publication request, then performs one Hevy create or update. A
   newly published routine remaps affected local program days after success.
   Uncertain remote outcomes are not retried automatically.

The assistant cannot perform steps 3 or 5.

## Privacy and backup

Corpus itself does not invoke an AI model. When a user starts either native CLI,
the compact Corpus context returned by the MCP tool can be sent to that CLI's
provider under the user's account and provider terms. The launcher prints this
before the session starts.

Most of that context is training data. The exception is the `recovery` section of
`corpus_program_analysis`: when the assistant reads it, summaries of the user's
sleep, resting heart rate, heart rate variability and body weight are sent to the
provider too. No other tool returns Google Health data, no other section includes
it, and the assistant is told to read it only when the user asks about sleep,
recovery or body weight. That limit is an instruction, not a permission check.

The data directory contains the SQLite database, proposal records and rationale
files, settings, exports, and the local assistant credential. Stop Corpus and
copy the entire directory for backup. Treat every backup as sensitive because it
contains personal training data and credentials. Restore by replacing the data
directory or selecting it with `CORPUS_DATA_DIR`.
