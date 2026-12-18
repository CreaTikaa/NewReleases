import crypto from 'node:crypto';

/**
 * The URL if it is an absolute http(s) URL, otherwise null. Feeds and store
 * APIs are not trusted to send only web links: a javascript: or data: URL
 * stored as a release link would run in the UI when clicked.
 */
export function safeHttpUrl(u: unknown): string | null {
  if (typeof u !== 'string') return null;
  const s = u.trim();
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    const parsed = new URL(s);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

/** Lowercase, without accents, featured artists and "official video" notes. */
function withoutTitleExtras(title: string): string {
  return title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\(feat\.?[^)]*\)|\[feat\.?[^\]]*\]/g, '')
    .replace(/\(ft\.?[^)]*\)|\[ft\.?[^\]]*\]/g, '')
    .replace(/\((official|lyric|audio|visualizer|music)[^)]*video\)/g, '')
    .replace(/\bofficial (audio|video|music video|lyric video)\b/g, '');
}

export function normalizeTitle(title: string): string {
  return withoutTitleExtras(title)
    .replace(/[–—\-]+/g, ' ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function cleanText(s: string | null | undefined): string {
  if (!s) return '';
  // Strip the Unicode replacement char (U+FFFD) and C0/C1 control chars that may
  // arrive when a client sends non-UTF-8 bytes (e.g. cp1252 from a Windows shell).
  let out = '';
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp === 0xFFFD) continue;
    if (cp < 0x20 && cp !== 0x09 && cp !== 0x0A && cp !== 0x0D) continue;
    if (cp >= 0x7F && cp <= 0x9F) continue;
    out += ch;
  }
  return out.trim();
}

export function normalizeArtistName(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * `s` for an exact comparison: case, accents and punctuation don't count, the
 * letters and digits of every script do. normalizeTitle and
 * normalizeArtistName keep only a-z and 0-9, so there any two Japanese titles
 * are both ''. Japanese voicing marks, which tell か from が, are kept; spaces
 * next to a Japanese or Chinese character are not, because sources disagree on
 * them (ラスト・ダンス, ラストダンス). Text with no letter or digit at all ("÷",
 * "!!!") stays as it is.
 */
function comparable(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f\ufe00-\ufe0f]/g, '')
    .replace(/[\u02b0-\u02ff]/g, ' ')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .replace(/(?<=[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}]) | (?=[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}])/gu, '')
    .trim() || s.trim();
}

/** Equal for the same release title, ignoring the extras normalizeTitle ignores. */
export function titleKey(title: string): string {
  return comparable(withoutTitleExtras(title));
}

export function sameTitle(a: string, b: string): boolean {
  return titleKey(a) === titleKey(b);
}

export function sameArtistName(a: string, b: string): boolean {
  return comparable(a) === comparable(b);
}

export function parseIsoDuration(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
  if (!m) return undefined;
  const h = m[1] ? parseInt(m[1], 10) : 0;
  const min = m[2] ? parseInt(m[2], 10) : 0;
  const s = m[3] ? parseInt(m[3], 10) : 0;
  return h * 3600 + min * 60 + s;
}

/**
 * The server's own calendar day as YYYY-MM-DD. SQLite's date('now') is UTC,
 * which, when the server's local timezone is ahead of UTC, is still yesterday
 * for a few hours after local midnight - long enough for "today's" releases to
 * read as tomorrow's every single night.
 */
export function localToday(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}


export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function plusMinutes(min: number): string {
  return new Date(Date.now() + min * 60_000).toISOString();
}

// Words that mark a non-release (promo, talk, clip) wherever they appear as a
// whole word.
const NEGATIVE_KEYWORDS = [
  'interview', 'trailer', 'teaser', 'behind the scenes', 'q&a', 'vlog',
  'podcast', 'recap', 'snippet', 'rehearsal', 'soundcheck', 'studio diary',
  'unboxing', 'press conference', 'live stream', 'livestream', 'tour diary',
];

// Words that are also ordinary song-title words ("Chain Reaction",
// "Countdown", "The Making of Me"). They only count inside brackets, or when
// the same part of the title also has a word like "video" or "album".
const AMBIGUOUS_KEYWORDS = [
  'reaction', 'clip', 'preview', 'countdown', 'documentary', 'announcement',
  'making of', 'qa',
];
const CONTEXT_WORDS = /(?<![\p{L}\p{N}])(video|videos|official|officiel|oficial|album|ep|tour|live|trailer|teaser|single)(?![\p{L}\p{N}])/u;

/** Lowercase and strip accents, so "Réaction" matches "reaction". */
function foldTitle(s: string): string {
  return s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

/** Whole-word pattern: spaces in a keyword also match hyphens or underscores; single words may take a plural s. */
function keywordPattern(k: string): RegExp {
  const words = k.split(' ').map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/&/g, '\\s*&\\s*'));
  const plural = /^[a-z]+$/.test(k) ? 's?' : '';
  return new RegExp(`(?<![\\p{L}\\p{N}])${words.join('[\\s_-]+')}${plural}(?![\\p{L}\\p{N}])`, 'u');
}

const PATTERNS = new Map([...NEGATIVE_KEYWORDS, ...AMBIGUOUS_KEYWORDS].map((k) => [k, keywordPattern(k)]));

/**
 * Split a title into the parts that describe it: each bracketed group, then
 * the rest split on " - ", "|", ":" and "//". "Song (Official Teaser)" gives
 * ["official teaser", "song"].
 */
function titleParts(t: string): { text: string; bracketed: boolean }[] {
  const parts: { text: string; bracketed: boolean }[] = [];
  const rest = t.replace(/[([{]([^)\]}]*)[)\]}]/g, (_m, inner: string) => {
    parts.push({ text: inner, bracketed: true });
    return ' ';
  });
  for (const p of rest.split(/\s[-\u2013\u2014]\s|\||:|\/\//)) parts.push({ text: p, bracketed: false });
  return parts;
}

export function findNegativeKeywords(title: string): string[] {
  const parts = titleParts(foldTitle(title));
  const found: string[] = [];
  for (const k of NEGATIVE_KEYWORDS) {
    if (parts.some((p) => PATTERNS.get(k)!.test(p.text))) found.push(k);
  }
  for (const k of AMBIGUOUS_KEYWORDS) {
    const re = PATTERNS.get(k)!;
    if (parts.some((p) => re.test(p.text) && (p.bracketed || CONTEXT_WORDS.test(p.text.replace(re, ' '))))) found.push(k);
  }
  return found;
}

const POSITIVE_KEYWORDS = [
  'official audio', 'official music video', 'official video',
  'official lyric video', 'lyric video', 'visualizer', 'audio',
];

export function findPositiveKeywords(title: string): string[] {
  const t = title.toLowerCase();
  return POSITIVE_KEYWORDS.filter((k) => t.includes(k));
}

export async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * fetch with retries on network errors, 429 and 503.
 *
 * The scheduler awaits every request in turn, so one request must never hold it
 * for long: each attempt times out after `timeoutMs` (30 s), and a Retry-After
 * longer than `maxWaitMs` (60 s) is not waited out. The 429/503 response is
 * returned instead, for the caller to back off (Spotify pauses itself). Before
 * this, a Spotify 429 asking for hours stalled every artist's sync.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  opts: { retries?: number; baseDelayMs?: number; maxWaitMs?: number; timeoutMs?: number } = {},
): Promise<Response> {
  const retries = opts.retries ?? 3;
  const base = opts.baseDelayMs ?? 500;
  const maxWait = opts.maxWaitMs ?? 60_000;
  const timeout = opts.timeoutMs ?? 30_000;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, init.signal ? init : { ...init, signal: AbortSignal.timeout(timeout) });
      if (res.status === 429 || res.status === 503) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const delay = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : base * Math.pow(2, attempt);
        if (delay > maxWait) return res;
        if (attempt < retries) {
          await sleep(delay);
          continue;
        }
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await sleep(base * Math.pow(2, attempt));
    }
  }
  throw lastErr;
}
