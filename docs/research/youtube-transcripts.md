# Getting a YouTube transcript from a link

Research record, 2026-09-16. Three agents investigated, in parallel, how Corpus
could fetch the transcript of a YouTube video automatically so the assistant
can summarise it. Every "works" claim below was tested from this laptop on that
date; YouTube changes its internals every few months, so re-test before relying
on any of it. The tested prototypes sit next to this file:
[yt-transcript.mjs](yt-transcript.mjs) (caption fetch, zero dependencies) and
[transcribe.swift](transcribe.swift) (on-device speech-to-text helper).

## Recommendation

Three tiers, in this order. Tier 1 covers the large majority of videos.
Tiers 2 and 3 are opt-in fallbacks the user triggers when tier 1 reports "no
captions" or a block.

| Tier | What | Cost to the user | Status |
| --- | --- | --- | --- |
| 1 | **Caption fetch through YouTube's Innertube `player` endpoint with the IOS/ANDROID client context, then `timedtext` as `json3`.** Zero dependencies, ~140 lines of Node using built-in `fetch`. | Nothing | Tested: manual captions, auto-generated captions, no captions, translation, private video, 8-request burst. All correct. |
| 2 | **On-device speech-to-text**: `yt-dlp` downloads the audio, macOS 26's `SpeechAnalyzer` transcribes it through a small Swift helper compiled on first use. Optional quality tier: `mlx-whisper large-v3-turbo` in a Python venv. | One user-installed binary (`yt-dlp_macos`); ~50 s per hour of video; nothing leaves the machine | Tested end to end on a 25-minute video: 22 s on this M4. |
| 3 | **Hosted transcript API with a user-supplied key**, Supadata being the best fit. Same shape as the Hevy key: an optional integration card in Settings. | Free tier of 100 transcripts a month; the video URL and the key leave the laptop | Documented from primary sources, not exercised. |

The official YouTube Data API is not an option: `captions.download` only works
for videos on the authenticated user's own channel.

## Tier 1: caption fetch (zero dependencies)

### What broke, and what works

The widely documented recipe (load the watch page, read
`ytInitialPlayerResponse.captions...captionTracks[].baseUrl`, fetch it) is
dead: the caption URL answers HTTP 200 with an empty `text/html` body. The
Innertube `player` endpoint with the WEB, MWEB, TVHTML5 and WEB_EMBEDDED
client contexts likewise returns `UNPLAYABLE`, "page needs to be reloaded",
or a sign-in bot check.

The **IOS and ANDROID client contexts** still return a playable response with
the full caption track list, and their caption URLs carry a `signature=` and
`key=` parameter that the WEB URL lacks. That is what makes `timedtext`
return content. No proof-of-origin (PO) token is needed for captions; PO
tokens gate media streams. Every maintained library and `yt-dlp` converge on
this same workaround.

```text
POST https://www.youtube.com/youtubei/v1/player
headers: content-type: application/json, user-agent: <client UA>,
         x-youtube-client-name: 5 (IOS) | 3 (ANDROID), x-youtube-client-version: <version>
body:    { context: { client: { clientName, clientVersion, ...device fields, hl, gl } },
           videoId, contentCheckOk: true, racyCheckOk: true }
→ playabilityStatus.status ('OK' | 'UNPLAYABLE' | 'LOGIN_REQUIRED' | 'ERROR'),
  videoDetails { title, author, lengthSeconds },
  captions.playerCaptionsTracklistRenderer.captionTracks[] { baseUrl, languageCode, kind ('asr' when auto-generated), name }

GET <track.baseUrl> with fmt=json3 (and optionally tlang=<code> for a server-side translation)
→ { events: [ { tStartMs, dDurationMs, segs: [ { utf8 } ] } ] }
```

### Test matrix (2026-09-16, residential IP)

| Video | Captions | Result |
| --- | --- | --- |
| `UF8uR6Z6KLc` (Stanford commencement) | manual English + 7 languages | 244 cues, 12,131 chars |
| `z3HNydXWuLg` (fitness vlog) | auto-generated English only | 408 cues, 14,600 chars |
| `1t7g690boao` (ambient stream) | none | `NO_CAPTIONS` |
| `UF8uR6Z6KLc` with `tlang=fr` | | French cues returned |
| `YbJOTdZBX1g` (private) | | `UNAVAILABLE: LOGIN_REQUIRED: This video is private` |
| 8 sequential fetches, no delay | | 8/8 OK, no 429, no bot check |

### Libraries considered

| Package | Version | Works today | Notes |
| --- | --- | --- | --- |
| `youtube-caption-extractor` | 1.10.2 (2026-05) | yes | 2 dependencies; returns `[]` silently when there are no captions. Good reference implementation of the same workaround. |
| `youtube-transcript` | 1.3.1 (2026-04) | partly | 0 dependencies, but returned the Arabic track for an English request. |
| `yt-dlp` | 2025.10 / 2026.08 | yes with `--extractor-args "youtube:player_client=ios,android"` | Default client fails on subtitles; needs Python 3.10+ or the standalone binary. |
| `youtube-transcript-api` (Python) | 1.2.4 | yes | Correct errors, but adds a Python runtime. |
| `youtubei.js` | 18.0.0 | no | `get_transcript` returns 400. |
| `@distube/ytdl-core` | 4.16.12 (2025-06) | no | Unmaintained; 21 transitive dependencies. |

Maintained packages all released fixes clustered in 2026, which suggests
YouTube breaks this path roughly every two to four months. The fragile part
is the pinned client name and version strings; when they rotate, every client
returns `UNPLAYABLE` at once, which is easy to detect and a two-line fix.

### Implementation notes for Corpus

- Put the client contexts in one constant so a rotation is a one-line bump.
  Try IOS, then ANDROID.
- Never trust the status code alone: an empty body on 200 is the failure mode.
- `captionTracks` absent means no transcript. Report it as such; do not
  summarise an empty string.
- Prefer a manual track (`kind` absent) over `asr`, and an exact locale over a
  base-language match. Tell the model when the text is machine-generated.
- Set `fmt=json3` with `URL.searchParams.set`, never by string concatenation:
  the ANDROID URL already carries `fmt=srv3` and the first occurrence wins.
- Caption URLs expire after about seven hours. Fetch immediately; persist the
  transcript in `knowledge_content` (origin `fetch`), never the URL.
- Keep the cue timestamps (`start`, `dur`) alongside the text, so the
  assistant can cite a position in the video.
- Distinguish `LOGIN_REQUIRED` with "not a bot" (the IP was flagged) from a
  genuinely private or age-gated video. Handle 429 explicitly even though it
  was not reproduced from a residential address.
- Optional self-healing escape hatch: if a `yt-dlp` binary exists on the
  machine, shell out to it with the mobile client args when the built-in path
  fails. `yt-dlp` is fixed within days of a YouTube change.

## Tier 2: on-device speech-to-text

For videos with no captions at all. Measured on this machine (Apple M4,
32 GB, macOS 26.6.2).

### Audio acquisition

```sh
yt-dlp -f 'bestaudio[ext=m4a]/bestaudio' --no-playlist --newline -o '<tmp>/%(id)s.%(ext)s' <url>
```

A 25-minute video is 23 MiB and downloads in about 6 s. No ffmpeg is needed:
AVFoundation and mlx-whisper both read the DASH m4a directly.

Prerequisites and traps:

- Document the **standalone `yt-dlp_macos` binary** (37 MB, self-updating
  with `yt-dlp -U`), not `pip install`: the system Python is 3.9, which pins
  pip to a stale 2025 release, and current `yt-dlp` requires Python 3.10+.
- Since late 2025 `yt-dlp` wants an external JavaScript runtime (Deno by
  default). Audio-only downloads currently still work without one through the
  `visionos` client, with a warning. Treat that as a fast path that may
  degrade: on a real failure, tell the user to install Deno or retry with
  `--extractor-args 'youtube:player_client=tv,android_vr,web_embedded'`.
- Check `--print duration` before downloading and confirm with the user above
  about two hours.

### Engines

| Engine | Install | Model on disk | 25 min of audio | Speed | Accuracy | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| Apple `SpeechTranscriber` (macOS 26) via a ~100 KB Swift helper | `swiftc` build, 4 s | 0 for Corpus (OS-managed, 10.7 s one-time download) | 22.4 s | 67–81× real time, 1.1 s CPU | Lowest of the three; mangled a noisy countdown and a proper name | Default: near-zero cost, nothing to host |
| `mlx-whisper` large-v3-turbo | Python 3.12 venv, 1.1 GB | 1.5 GB | 91.8 s | 15–16× | Best; only engine that got the hard lines right | Opt-in quality tier |
| `parakeet-mlx` tdt-0.6b-v3 | venv, 520 MB | 2.3 GB | 51.4 s | 29–33× | Middle | Not needed |
| `whisper.cpp` 1.9.4 | source build only (no macOS binaries in releases) | 1.5 GB | published: ~2× slower than mlx-whisper | Best | Build burden with no speed benefit |
| `faster-whisper` | venv | 1.5 GB | published: ~3× real time, CPU only on Mac | Best | Wrong platform |
| Vosk | small | ~50 MB | fast | Well below Whisper class | Only if disk mattered |

Speed ranking is the inverse of accuracy ranking. Apple is right for
searchable text of clean speech; Whisper turbo is right when the transcript
will be quoted. Whichever engine ran should be recorded with the content so a
complaint can be traced and re-run.

Apple API facts learned from the SDK: on macOS 26 the file-input helpers are
macOS 27 only, so the helper reads the file with `AVAudioFile`, converts to
`SpeechAnalyzer.bestAvailableAudioFormat`, and streams `AnalyzerInput`. The
unbundled CLI triggered no consent dialog. Thirty locales are supported;
installing `en-US` pulls every English variant. `simonw/speech-analyzer-cli`
is an existing CLI over the same API if maintaining Swift is unwelcome.

### How Node would drive it

Spawn without a shell, arguments as an array. Parse `[download] 12.3%` lines
from `yt-dlp` for progress. The helper prints JSON `{ locale, text, segments:
[{ start, end, text }] }` on stdout and human progress on stderr, so Node can
parse stdout wholesale. Delete the audio on success. Never run this tier
automatically: it is a multi-minute, battery-consuming job the user should
start after tier 1 has said "no captions", with an estimate shown first
(duration ÷ 60 for Apple, ÷ 15 for Whisper).

Failure modes to handle: `yt-dlp` missing (point at the binary, do not
auto-install); `yt-dlp` stale (prompt `yt-dlp -U`, the most common breakage);
JS runtime now required; 403 or bot check (retry with non-PO clients, then
offer `--cookies-from-browser safari`); macOS below 26 (fall back to Whisper);
model download vs no network; `swiftc` absent (`xcode-select --install`);
non-English audio (check supported locales, else Whisper); live, private or
age-gated video (fail fast with the specific message).

## Tier 3: hosted transcript APIs

| Service | API | Auth | Free tier | Paid | Timestamps | Data retention | Verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Supadata | `GET /v1/transcript` | `x-api-key` | 100 credits/month, no card, 1 req/s | from $5/month for 300 | yes (`offset`, `duration` in ms) | media not stored; job results deleted after 1 h; DPA offered | Best fit |
| TranscriptAPI.com | REST + MCP | bearer | 100 credits | $5/month for 1,000 | yes | logs requested video ids for a year | Cheapest per transcript |
| SearchAPI.io | `engine=youtube_transcripts` | key | 100 requests | $40/month for 10,000 | yes, `transcript_type` | standard SaaS | Well shaped, overpriced for one user |
| Apify actors | run/poll/dataset | token | $5 credit/month | $10 per 1,000 | optional | per actor, third-party code | Too heavy for one call |
| SerpApi | `engine=youtube_video_transcript` | key | 250/month | $25/month for 1,000 | yes | only on higher tiers | Overpriced |
| youtube-transcript.io | `POST /api/transcripts` | basic | 25/month | $9.99/month | yes | undocumented; ad network in the stack | Avoid |
| RapidAPI listings | gateway | RapidAPI key | varies | varies | usually | none meaningful; key exposes the whole RapidAPI account | Avoid |
| Tactiq, NoteGPT, Kome | none (websites only) | | | | | | Not integrable |

Supadata request shape, for when this is built:

```text
GET https://api.supadata.ai/v1/transcript?url=<video url>&text=false&mode=native
x-api-key: <user key>
200 → { content: [ { text, offset, duration, lang } ], lang, availableLangs }
202 → { jobId } for long videos; poll GET /v1/transcript/{jobId}; results expire after 1 h
401 bad key · 429 out of credits or rate limit (same code: surface the body) · 404 unavailable · 403 auth-required content
```

Use `mode=native`: `auto` silently falls back to AI generation at 2 credits
per minute of video, which would spend the free month on one long video.

### Official API and terms

- YouTube Data API v3 `captions.download` requires OAuth and "permission to
  edit the video". Third-party videos return 403. No quota tier changes this.
- YouTube's Terms of Service prohibit automated access without permission;
  the API Developer Policies prohibit scraping and separating audio from
  video. A hosted vendor relocates that exposure rather than removing it, and
  Supadata's terms put compliance responsibility on the caller.
- Enforcement in practice targets volume from datacenter addresses (documented
  blocks from AWS, GCP, Azure, Hetzner and similar; PO-token checks in 2025 and
  2026). A laptop on a residential connection at human request rates is not
  that profile, which is why tier 1 works day to day and why a hosted service
  is a fallback rather than the default.
- If the owner wants the conservative shape: keep the summary durably and
  treat the raw transcript as replaceable. Corpus already stores the two
  separately.

### Privacy

Tier 1 sends the video id to YouTube from the laptop, which the user's browser
would do anyway. Tier 2 sends the same to YouTube and nothing anywhere else.
Tier 3 sends the video URL and the user's vendor key to the vendor, which
reveals which videos the user chose to summarise. Any of these fits the
"user-initiated integration" exception in the local-first promise; tier 3
deserves one sentence in the docs so the promise stays accurate.

## Sources

Tier 1: yt-dlp PO Token Guide and issues #17389, #12482;
youtube-transcript-api issues #511 and #593; the IP-blocked guide
(github.com/hxckya/youtube-transcript-ip-blocked-guide); package registries
for the versions above. Tier 2: yt-dlp issues #15012 and #14404, the yt-dlp
installation wiki, whisper.cpp releases, the January 2026 mlx-whisper vs
whisper.cpp benchmark (notes.billmill.org), faster-whisper issues #515 and
#911, senstella/parakeet-mlx, simonw/speech-analyzer-cli, and the macOS 26
`Speech.framework` swiftinterface read from the local SDK. Tier 3: Google's
`captions.download` and `captions.list` reference pages, the YouTube API
Services Terms and Developer Policies, youtube.com/t/terms, and the pricing,
docs, privacy and terms pages of each vendor listed.
