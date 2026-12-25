// Six invented sources that demo mode's empty state can add, so the Library,
// the Queue and every card state have something to show before the user has
// saved anything real. Everything here is fiction: the creators, the shows and
// the claims are made up, and every link points at example.com, which is the
// reserved documentation domain and never resolves to a real page.
//
// Each entry is a `POST /api/knowledge` body, so the server validates and
// dedupes them exactly as it would a hand-typed source. The mix is deliberate:
// four kinds, three unread (one with no duration), and three read and rated,
// one of which has no summary yet. `summary_by` is the server's to set, so
// every sample summary comes back as the user's own.

export const SAMPLE_SOURCES = [
  {
    kind: 'video',
    title: 'Creatine: the boring supplement that actually works',
    url: 'https://example.com/watch/creatine-basics',
    creator: 'Barbell Evidence',
    published_on: '2026-04-18',
    duration_minutes: 23,
    topics: ['supplements', 'training'],
    tags: ['creatine', 'dosing', 'myths'],
    status: 'read',
    rating: 5,
    summary: 'Monohydrate is the only form with a deep evidence base. A flat 3–5 g a day reaches saturation in about a month with no loading phase, and the timing barely matters — adherence does. The weight that shows up in week one is water inside the muscle, not fat.\n\nThe cognitive claims are far weaker than the strength ones and mostly come from sleep-deprived subjects.',
    notes: 'Settles the loading-phase argument for me. Keep the 5 g with breakfast so I never have to think about it.',
  },
  {
    kind: 'podcast',
    title: 'Sleep debt and the strength athlete',
    url: 'https://example.com/episodes/sleep-debt-and-strength',
    creator: 'The Long Game',
    published_on: '2026-03-02',
    duration_minutes: 58,
    topics: ['recovery', 'health'],
    tags: ['sleep', 'deload', 'fatigue'],
    status: 'read',
    rating: 4,
    summary: 'Two nights under six hours is enough to blunt force production measurably, and the athlete almost never notices — perceived effort rises before performance falls.\n\nThe practical fix is not more sleep on the night before a hard session but a stable wake time across the week, plus a planned deload when the debt has already been taken on.',
    notes: 'The wake-time point is the one I keep ignoring. Worth a month of actually holding it.',
  },
  {
    kind: 'article',
    title: 'Protein distribution across the day: does it matter?',
    url: 'https://example.com/articles/protein-distribution',
    creator: 'Mira Oyelaran',
    published_on: '2026-05-21',
    duration_minutes: 12,
    topics: ['nutrition'],
    tags: ['protein', 'meal-timing'],
    status: 'read',
    rating: 3,
    // Read but not written up, so the Queue has something to offer "Add
    // summary" on and a read card shows the "No summary yet" state.
    summary: '',
    notes: 'Worth re-reading before I change anything about breakfast.',
  },
  {
    kind: 'paper',
    title: 'Blood flow restriction after knee surgery: a small randomised trial',
    url: 'https://example.com/papers/bfr-post-op-knee',
    creator: 'Halvorsen, Achebe & Reid',
    published_on: '2025-11-09',
    duration_minutes: 35,
    topics: ['injury', 'training'],
    tags: ['bfr', 'rehab', 'knees'],
    status: 'unread',
    summary: '',
    notes: '',
  },
  {
    kind: 'video',
    title: 'Hip mobility that survives contact with a heavy squat',
    url: 'https://example.com/watch/hip-mobility-for-squats',
    creator: 'Field Notes on Movement',
    published_on: '2026-06-30',
    duration_minutes: 16,
    topics: ['mobility', 'training'],
    tags: ['hips', 'squat', 'warm-up'],
    status: 'unread',
    summary: '',
    notes: 'Saved after the session where my depth fell apart on the third set.',
  },
  {
    kind: 'book',
    title: 'The Patient Lifter',
    url: 'https://example.com/books/the-patient-lifter',
    creator: 'Dr Ada Lindqvist',
    published_on: '2024-09-01',
    // No duration: the Queue's "without a duration" suffix needs a source it
    // cannot put a number on.
    duration_minutes: null,
    topics: ['mindset', 'training'],
    tags: ['habits', 'consistency', 'long-term'],
    status: 'unread',
    summary: '',
    notes: '',
  },
];
