// Zero-dependency YouTube transcript fetcher. Node 24, built-in fetch only.
// Usage: node yt-transcript.mjs <url-or-id> [langPref] [--tlang=xx]

const IOS = {
  name: 5,
  ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X)',
  ctx: { clientName: 'IOS', clientVersion: '20.10.4', deviceMake: 'Apple',
         deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22D82' },
};
const ANDROID = {
  name: 3,
  ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 12) gzip',
  ctx: { clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 31,
         osName: 'Android', osVersion: '12' },
};

export function parseVideoId(input) {
  if (/^[\w-]{11}$/.test(input)) return input;
  let u;
  try { u = new URL(input); } catch { throw new Error(`Not a URL or video id: ${input}`); }
  if (u.hostname === 'youtu.be') return u.pathname.slice(1, 12);
  if (!/(^|\.)youtube(-nocookie)?\.com$/.test(u.hostname)) throw new Error(`Not a YouTube URL: ${u.hostname}`);
  const v = u.searchParams.get('v');
  if (v) return v;
  const m = u.pathname.match(/^\/(?:embed|shorts|live|v)\/([\w-]{11})/);
  if (m) return m[1];
  throw new Error(`No video id in URL: ${input}`);
}

async function player(client, videoId, signal) {
  const res = await fetch('https://www.youtube.com/youtubei/v1/player', {
    method: 'POST', signal,
    headers: {
      'content-type': 'application/json',
      'user-agent': client.ua,
      'accept-language': 'en-US,en;q=0.9',
      'x-youtube-client-name': String(client.name),
      'x-youtube-client-version': client.ctx.clientVersion,
    },
    body: JSON.stringify({
      context: { client: { ...client.ctx, hl: 'en', gl: 'US' } },
      videoId, contentCheckOk: true, racyCheckOk: true,
    }),
  });
  if (res.status === 429) throw new Error('RATE_LIMITED: YouTube returned 429');
  if (!res.ok) throw new Error(`PLAYER_HTTP_${res.status}`);
  return res.json();
}

function pickTrack(tracks, langPref) {
  const langs = Array.isArray(langPref) ? langPref : [langPref ?? 'en'];
  for (const want of langs) {
    const exact = t => t.languageCode === want;
    const loose = t => t.languageCode.split('-')[0] === want.split('-')[0];
    const manual = tracks.filter(t => !t.kind);
    const asr = tracks.filter(t => t.kind === 'asr');
    for (const pool of [manual, asr]) {
      const hit = pool.find(exact) ?? pool.find(loose);
      if (hit) return hit;
    }
  }
  return tracks.find(t => !t.kind) ?? tracks[0] ?? null;
}

function json3ToCues(json) {
  const out = [];
  for (const ev of json.events ?? []) {
    if (!ev.segs) continue;
    const text = ev.segs.map(s => s.utf8 ?? '').join('')
      .replace(/\r/g, '').replace(/\n/g, ' ').trim();
    if (!text || text === '​') continue;
    out.push({ start: (ev.tStartMs ?? 0) / 1000, dur: (ev.dDurationMs ?? 0) / 1000, text });
  }
  return out;
}

export async function getTranscript(input, { lang = ['en'], tlang, timeoutMs = 20000 } = {}) {
  const videoId = parseVideoId(input);
  const ac = AbortSignal.timeout(timeoutMs);
  let info = null, lastReason = null;
  for (const client of [IOS, ANDROID]) {
    const j = await player(client, videoId, ac);
    const st = j.playabilityStatus?.status;
    if (st === 'OK') { info = j; break; }
    lastReason = `${st}: ${j.playabilityStatus?.reason ?? ''}`.trim();
    if (st === 'LOGIN_REQUIRED' && /not a bot/i.test(j.playabilityStatus?.reason ?? '')) {
      throw new Error(`BOT_CHECK: YouTube demanded sign-in (IP likely flagged). ${lastReason}`);
    }
  }
  if (!info) throw new Error(`UNAVAILABLE: ${lastReason ?? 'no playable response'}`);

  const details = info.videoDetails ?? {};
  const meta = { videoId, title: details.title, author: details.author,
                 lengthSeconds: Number(details.lengthSeconds) || null };

  const tracks = info.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
  if (!tracks.length) throw new Error(`NO_CAPTIONS: no caption tracks for ${videoId}`);

  const track = pickTrack(tracks, lang);
  const url = new URL(track.baseUrl);
  url.searchParams.set('fmt', 'json3');
  if (tlang) url.searchParams.set('tlang', tlang);

  const res = await fetch(url, {
    signal: ac,
    headers: { 'user-agent': IOS.ua, 'accept-language': 'en-US,en;q=0.9' },
  });
  if (res.status === 429) throw new Error('RATE_LIMITED: timedtext returned 429');
  if (!res.ok) throw new Error(`TIMEDTEXT_HTTP_${res.status}`);
  const body = await res.text();
  if (!body.trim()) throw new Error('EMPTY_TIMEDTEXT: caption URL returned 0 bytes (signature/PO-token path broken)');

  let cues;
  try { cues = json3ToCues(JSON.parse(body)); }
  catch { throw new Error('PARSE_FAILED: timedtext body was not json3'); }
  if (!cues.length) throw new Error('EMPTY_TRANSCRIPT: json3 contained no text segments');

  return {
    ...meta,
    language: track.languageCode,
    generated: track.kind === 'asr',
    translatedTo: tlang ?? null,
    availableLanguages: tracks.map(t => ({ code: t.languageCode, asr: t.kind === 'asr' })),
    cues,
    text: cues.map(c => c.text).join(' ').replace(/\s+/g, ' ').trim(),
  };
}

if (import.meta.filename === process.argv[1]) {
  const [, , input, langArg] = process.argv;
  const tlangArg = process.argv.find(a => a.startsWith('--tlang='))?.slice(8);
  try {
    const r = await getTranscript(input, { lang: (langArg && !langArg.startsWith('--') ? [langArg] : ['en']), tlang: tlangArg });
    console.log(`OK  ${r.title} [${r.author}] ${r.lengthSeconds}s`);
    console.log(`    lang=${r.language} asr=${r.generated} tlang=${r.translatedTo} cues=${r.cues.length} chars=${r.text.length}`);
    console.log(`    langs=${r.availableLanguages.slice(0, 8).map(l => l.code + (l.asr ? '(asr)' : '')).join(',')}`);
    console.log(`    first cue @${r.cues[0].start}s: ${JSON.stringify(r.cues[0].text.slice(0, 70))}`);
  } catch (e) {
    console.log(`FAIL ${input}: ${e.message}`);
  }
}
