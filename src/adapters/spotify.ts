import { fetchWithRetry, safeHttpUrl } from '../util.js';
import { config } from '../config.js';
import type { ArtistRow, RawEvidence, ReleaseKind } from '../types.js';

const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const API = 'https://api.spotify.com/v1';

let accessToken: string | null = null;
let expiresAt = 0;
// A 403 (Spotify refusing an app in development mode, or a market it does not
// serve) pauses the adapter for a while instead of until the next restart, so
// a lifted restriction is picked up without anyone touching the server.
const BLOCK_COOLDOWN_MS = 60 * 60_000;
// A 429 that fetchWithRetry did not wait out pauses the adapter for as long as
// Spotify asks (Retry-After), between 1 minute and 24 hours.
const RATE_LIMIT_MIN_MS = 60_000;
const RATE_LIMIT_MAX_MS = 24 * 60 * 60_000;

/**
 * Spotify counts its quota per group of endpoints: polling can use up the one
 * for artists' albums while search still answers. So QUOTA_EXCEEDED pauses only
 * the kind of request that got it. A 403 or a plain rate limit pauses 'all'.
 */
export type SpotifyRequest = 'search' | 'albums' | 'artists' | 'other';
const pauses = new Map<SpotifyRequest | 'all', { until: number; reason: string }>();

function requestKind(pathname: string): SpotifyRequest {
  if (pathname === '/search') return 'search';
  if (/^\/artists\/[^/]+\/albums$/.test(pathname)) return 'albums';
  return pathname.startsWith('/artists') ? 'artists' : 'other';
}

/** The pause that stops this kind of request; without a kind, any pause. */
function activePause(kind?: SpotifyRequest): { until: number; reason: string } | null {
  const keys = kind ? ['all', kind] as const : [...pauses.keys()];
  const active = keys.map((k) => pauses.get(k)).filter((p) => !!p && Date.now() < p.until) as { until: number; reason: string }[];
  return active.sort((a, b) => b.until - a.until)[0] ?? null;
}

/** Spotify is configured and not paused: for this kind of request, or at all. */
export function isAvailable(kind?: SpotifyRequest): boolean { return config.spotify.enabled && !activePause(kind); }
/** When Spotify is asked again (ISO), or null when it isn't paused. */
export function pausedUntil(kind?: SpotifyRequest): string | null {
  const p = config.spotify.enabled ? activePause(kind) : null;
  return p ? new Date(p.until).toISOString() : null;
}
export function blockedReason(kind?: SpotifyRequest): string { return activePause(kind)?.reason ?? ''; }

function pause(kind: SpotifyRequest | 'all', ms: number, reason: string): void {
  pauses.set(kind, { until: Date.now() + ms, reason });
  console.warn(`[spotify] ${kind === 'all' ? '' : `${kind} requests `}paused for ${Math.round(ms / 60_000)} min: ${reason}`);
}

async function pauseForRateLimit(res: Response, kind: SpotifyRequest | 'all'): Promise<never> {
  const body = await res.json().catch(() => null) as { error?: { reason?: unknown } } | null;
  const quota = body?.error?.reason === 'QUOTA_EXCEEDED';
  const retryAfter = Number(res.headers.get('retry-after'));
  const ms = Math.min(RATE_LIMIT_MAX_MS, Math.max(RATE_LIMIT_MIN_MS, Number.isFinite(retryAfter) ? retryAfter * 1000 : 0));
  const reason = `${quota ? `request quota used up for ${kind}` : 'rate limited'} (429), Retry-After ${Number.isFinite(retryAfter) ? `${retryAfter} s` : 'not given'}`;
  pause(quota ? kind : 'all', ms, reason);
  throw new Error(`Spotify ${reason}`);
}

function assertNotPaused(kind?: SpotifyRequest): void {
  const p = kind ? activePause(kind) : pauses.get('all');
  if (p && Date.now() < p.until) throw new Error(`Spotify paused until ${new Date(p.until).toISOString()}: ${p.reason}`);
}

async function token(): Promise<string> {
  if (!config.spotify.enabled) throw new Error('Spotify not configured');
  assertNotPaused();
  if (accessToken && Date.now() < expiresAt - 30_000) return accessToken;
  const basic = Buffer.from(`${config.spotify.clientId}:${config.spotify.clientSecret}`).toString('base64');
  const res = await fetchWithRetry(TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  if (res.status === 429) await pauseForRateLimit(res, 'all');
  if (!res.ok) throw new Error(`Spotify token -> ${res.status}`);
  const j = (await res.json()) as { access_token: string; expires_in: number };
  accessToken = j.access_token;
  expiresAt = Date.now() + j.expires_in * 1000;
  return accessToken;
}

async function sget<T>(pathname: string, params: Record<string, string> = {}): Promise<T> {
  const kind = requestKind(pathname);
  assertNotPaused(kind);
  const t = await token();
  const url = new URL(`${API}${pathname}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetchWithRetry(url.toString(), {
    headers: { Authorization: `Bearer ${t}` },
  });
  if (res.status === 403) {
    const body = await res.text().catch(() => '');
    const reason = body.slice(0, 200) || '403 Forbidden';
    pause('all', BLOCK_COOLDOWN_MS, reason);
    throw new Error(`Spotify blocked: ${reason}`);
  }
  if (res.status === 429) await pauseForRateLimit(res, kind);
  if (!res.ok) throw new Error(`Spotify ${pathname} -> ${res.status}`);
  return (await res.json()) as T;
}

export interface SpotifyArtistHit {
  id: string;
  name: string;
  genres?: string[];
  images?: { url: string }[];
  external_urls?: { spotify?: string };
  popularity?: number;
}

export async function searchArtists(query: string, limit = 8): Promise<SpotifyArtistHit[]> {
  if (!config.spotify.enabled) return [];
  type Resp = { artists?: { items?: SpotifyArtistHit[] } };
  const r = await sget<Resp>('/search', {
    q: query,
    type: 'artist',
    limit: String(Math.min(limit, 10)),
  });
  return r.artists?.items ?? [];
}

export interface SpotifyReleaseHit {
  type: 'track' | 'album';
  name: string;
  url: string;
  album_type?: string;
  artists: { id: string; name: string }[];
}

/**
 * Tracks and albums matching a release title by an artist. The title goes in
 * unfiltered: a `track:` filter drops albums from the album results.
 */
export async function searchRelease(artistName: string, title: string): Promise<SpotifyReleaseHit[]> {
  if (!config.spotify.enabled) return [];
  const quote = (s: string) => s.replace(/"/g, ' ').trim();
  type Item = { name: string; album_type?: string; external_urls?: { spotify?: string }; artists?: { id: string; name: string }[] };
  type Resp = { tracks?: { items?: Item[] }; albums?: { items?: Item[] } };
  const r = await sget<Resp>('/search', {
    q: `${quote(title)} artist:"${quote(artistName)}"`,
    type: 'track,album',
    limit: '10',
    market: config.spotify.market,
  });
  const out: SpotifyReleaseHit[] = [];
  const add = (type: 'track' | 'album', items: Item[] | undefined) => {
    for (const it of items ?? []) {
      const url = it.external_urls?.spotify;
      if (url) out.push({ type, name: it.name, url, album_type: it.album_type, artists: it.artists ?? [] });
    }
  };
  add('track', r.tracks?.items);
  add('album', r.albums?.items);
  return out;
}

interface SpotifyAlbum {
  id: string;
  album_type?: string;
  album_group?: string;
  total_tracks?: number;
  release_date?: string;
  release_date_precision?: string;
  name: string;
  external_urls?: { spotify?: string };
  external_ids?: { isrc?: string; upc?: string; ean?: string };
  artists?: { id: string; name: string }[];
  images?: { url: string; width?: number; height?: number }[];
}

function pickImage(images: { url: string; width?: number }[] | undefined): string | undefined {
  if (!images?.length) return undefined;
  // Prefer ~300px; otherwise the middle of the list
  const sorted = [...images].sort((a, b) => (a.width ?? 0) - (b.width ?? 0));
  const target = sorted.find((i) => (i.width ?? 0) >= 250);
  return (target ?? sorted[Math.floor(sorted.length / 2)]).url;
}

interface SpotifyTrack {
  id: string;
  name: string;
  duration_ms?: number;
  external_ids?: { isrc?: string };
  external_urls?: { spotify?: string };
  preview_url?: string | null;
  track_number?: number;
  artists?: { id: string; name: string }[];
}

interface SpotifyAlbumDetail extends SpotifyAlbum {
  tracks?: { items?: SpotifyTrack[] };
}

function mapKind(t?: string, total?: number): ReleaseKind {
  if ((t ?? '').toLowerCase() === 'single' && (total ?? 1) === 1) return 'song';
  switch ((t ?? '').toLowerCase()) {
    case 'single': return 'single';
    case 'album': return 'album';
    case 'compilation': return 'compilation';
    default: return 'unknown';
  }
}

/** Highest `limit` Spotify accepts on /artists/{id}/albums. */
const SPOTIFY_ALBUMS_LIMIT = 10;

export async function fetchEvidenceForArtist(artist: ArtistRow): Promise<RawEvidence[]> {
  if (!config.spotify.enabled || !artist.spotify_id) return [];
  type Resp = { items?: SpotifyAlbum[] };
  // Spotify now answers 400 "Invalid limit" above 10 on this endpoint. With
  // include_groups=album,single it lists every album before any single, so an
  // artist with 10+ albums would never show a new single: ask once per group,
  // each newest first.
  const pages = await Promise.all(['album', 'single'].map((group) =>
    sget<Resp>(`/artists/${artist.spotify_id}/albums`, {
      include_groups: group,
      limit: String(SPOTIFY_ALBUMS_LIMIT),
      market: config.spotify.market,
    })));
  const seen = new Set<string>();
  const items = pages.flatMap((p) => p.items ?? []).filter((a) => !seen.has(a.id) && !!seen.add(a.id));
  const out: RawEvidence[] = [];
  for (const a of items) {
    out.push({
      artist_id: artist.id,
      source_type: 'spotify',
      source_key: a.id,
      source_url: a.external_urls?.spotify ?? null,
      published_at: a.release_date ?? null,
      raw_title: a.name,
      extracted_fields: {
        release_kind: mapKind(a.album_type, a.total_tracks),
        track_count: a.total_tracks,
        release_date: a.release_date,
        upc: a.external_ids?.upc,
        external_ids: a.external_ids as Record<string, string> | undefined,
        image_url: pickImage(a.images),
      },
    });
  }
  return out;
}

export async function getArtist(id: string): Promise<SpotifyArtistHit | null> {
  if (!config.spotify.enabled) return null;
  try {
    return await sget<SpotifyArtistHit>(`/artists/${id}`);
  } catch {
    return null;
  }
}

/** How long to wait for Spotify's public page. */
const PAGE_TIMEOUT_MS = 5_000;

/**
 * An artist's name and picture from Spotify's public oEmbed page. It needs no
 * key and doesn't count toward the API quota, so a pasted link still works
 * while the API is paused.
 */
export async function getArtistFromPage(id: string): Promise<SpotifyArtistHit | null> {
  const page = `https://open.spotify.com/artist/${encodeURIComponent(id)}`;
  try {
    const res = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(page)}`, {
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { title?: unknown; thumbnail_url?: unknown };
    const name = typeof j.title === 'string' ? j.title.trim() : '';
    if (!name) return null;
    const image = safeHttpUrl(j.thumbnail_url);
    return { id, name, images: image ? [{ url: image }] : [], external_urls: { spotify: page } };
  } catch {
    return null;
  }
}

interface PlaylistTracksResp {
  items?: { track?: { artists?: { id: string; name: string }[] } | null }[];
  next?: string | null;
}

export interface PlaylistArtist {
  id: string;
  name: string;
  image?: string;
  popularity?: number;
}

/**
 * Pull every unique artist from a Spotify playlist. Walks the paginated
 * tracks endpoint; bails after a generous cap so a runaway playlist can't
 * exhaust the quota. Returns artists with images hydrated.
 */
export async function getPlaylistArtists(playlistId: string, cap = 500): Promise<PlaylistArtist[]> {
  if (!config.spotify.enabled) throw new Error('Spotify not configured');
  const uniq = new Map<string, { id: string; name: string }>();
  let offset = 0;
  const pageSize = 100;
  while (uniq.size < cap) {
    const page = await sget<PlaylistTracksResp>(`/playlists/${playlistId}/tracks`, {
      limit: String(pageSize),
      offset: String(offset),
      fields: 'items(track(artists(id,name))),next',
    });
    const items = page.items ?? [];
    if (items.length === 0) break;
    for (const it of items) {
      for (const a of it.track?.artists ?? []) {
        if (a.id && !uniq.has(a.id)) uniq.set(a.id, { id: a.id, name: a.name });
      }
    }
    if (!page.next) break;
    offset += pageSize;
  }
  const ids = Array.from(uniq.keys()).slice(0, cap);
  if (!ids.length) return [];

  // Hydrate images in chunks of 50 via /v1/artists?ids=...
  const out = new Map<string, PlaylistArtist>();
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    try {
      const r = await sget<{ artists?: SpotifyArtistHit[] }>('/artists', { ids: chunk.join(',') });
      for (const a of r.artists ?? []) {
        out.set(a.id, { id: a.id, name: a.name, image: a.images?.[0]?.url, popularity: a.popularity });
      }
    } catch {
      // fall back to bare name+id
      for (const id of chunk) {
        const base = uniq.get(id);
        if (base) out.set(id, base);
      }
    }
  }
  return Array.from(out.values());
}

export function parsePlaylistId(input: string): string | null {
  const m = /open\.spotify\.com\/(?:intl-[a-z-]+\/)?playlist\/([A-Za-z0-9]+)/.exec(input)
    ?? /^spotify:playlist:([A-Za-z0-9]+)/.exec(input);
  return m ? m[1] : null;
}

export async function getAlbumDetail(albumId: string): Promise<SpotifyAlbumDetail | null> {
  if (!config.spotify.enabled) return null;
  try {
    return await sget<SpotifyAlbumDetail>(`/albums/${albumId}`, { market: config.spotify.market });
  } catch {
    return null;
  }
}
