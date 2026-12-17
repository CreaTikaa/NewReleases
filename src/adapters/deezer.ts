import { fetchWithRetry, sleep } from '../util.js';
import { userAgent } from '../config.js';
import type { ArtistRow, RawEvidence, ReleaseKind } from '../types.js';

const API = 'https://api.deezer.com';

// Deezer doesn't publish a hard request cap, but to be polite stay around 30/s max.
let lastCallAt = 0;
async function gate(): Promise<void> {
  const since = Date.now() - lastCallAt;
  if (since < 60) await sleep(60 - since);
  lastCallAt = Date.now();
}

async function dget<T>(pathname: string, params: Record<string, string> = {}): Promise<T> {
  await gate();
  const url = new URL(`${API}${pathname}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetchWithRetry(url.toString(), {
    headers: { 'User-Agent': userAgent(), Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Deezer ${pathname} -> ${res.status}`);
  return (await res.json()) as T;
}

export interface DeezerArtistHit {
  id: number;
  name: string;
  picture_medium?: string;
  picture_big?: string;
  nb_album?: number;
  nb_fan?: number;
  link?: string;
}

export async function searchArtists(query: string, limit = 8): Promise<DeezerArtistHit[]> {
  type Resp = { data?: DeezerArtistHit[] };
  const r = await dget<Resp>('/search/artist', { q: query, limit: String(limit) });
  return r.data ?? [];
}

/** Artists Deezer considers related to the given one. Free, no auth. */
export async function getRelatedArtists(id: string, limit = 30): Promise<DeezerArtistHit[]> {
  type Resp = { data?: DeezerArtistHit[] };
  const r = await dget<Resp>(`/artist/${id}/related`, { limit: String(limit) });
  return r.data ?? [];
}

export async function getArtist(id: string): Promise<DeezerArtistHit | null> {
  try {
    return await dget<DeezerArtistHit>(`/artist/${id}`);
  } catch {
    return null;
  }
}

/** The titles of an artist's albums, EPs and singles (up to 100). */
export async function getAlbumTitles(id: string): Promise<string[]> {
  type Resp = { data?: { title?: string }[] };
  const r = await dget<Resp>(`/artist/${id}/albums`, { limit: '100' });
  return (r.data ?? []).map((a) => a.title ?? '').filter(Boolean);
}

export interface DeezerTrackFresh {
  id: number;
  title: string;
  preview?: string;
  link?: string;
}

/**
 * Fetch one track directly. Deezer's preview MP3 URLs are SIGNED and expire
 * after a few hours, so stored preview_url values go stale; this returns a
 * freshly-signed one.
 */
export async function getTrack(id: string): Promise<DeezerTrackFresh | null> {
  try {
    return await dget<DeezerTrackFresh>(`/track/${id}`);
  } catch {
    return null;
  }
}

interface DeezerAlbum {
  id: number;
  title: string;
  link?: string;
  cover_medium?: string;
  cover_big?: string;
  release_date?: string;
  record_type?: 'single' | 'ep' | 'album' | 'compile';
  nb_tracks?: number;
  explicit_lyrics?: boolean;
}

interface DeezerTrack {
  id: number;
  title: string;
  duration?: number;     // seconds
  preview?: string;      // mp3 URL (full 30s, no auth required)
  link?: string;
  isrc?: string;
  explicit_lyrics?: boolean;
}

interface DeezerAlbumDetail extends DeezerAlbum {
  upc?: string;
  tracks?: { data?: DeezerTrack[] };
}

async function getAlbumDetail(id: number): Promise<DeezerAlbumDetail | null> {
  try {
    return await dget<DeezerAlbumDetail>(`/album/${id}`);
  } catch {
    return null;
  }
}

/** Deezer's record_type and track count as a release kind. A one-track single is a song. */
export function deezerKind(recordType: string | undefined, trackCount: number | undefined): ReleaseKind {
  switch (recordType) {
    case 'single': return trackCount === 1 ? 'song' : 'single';
    case 'ep': return 'ep';
    case 'album': return 'album';
    case 'compile': return 'compilation';
    default: return trackCount === 1 ? 'song' : 'unknown';
  }
}

/**
 * Emit per-track evidence (with preview URLs and ISRCs where Deezer provides
 * them) by drilling into each album. This brings Deezer to song-level parity
 * with iTunes, needed to render previews and to cross-source-dedupe by
 * ISRC.
 */
export async function fetchEvidenceForArtist(artist: ArtistRow): Promise<RawEvidence[]> {
  if (!artist.deezer_id) return [];
  type Resp = { data?: DeezerAlbum[] };
  const r = await dget<Resp>(`/artist/${artist.deezer_id}/albums`, { limit: '50' });
  const albums = r.data ?? [];
  const out: RawEvidence[] = [];

  for (const a of albums) {
    const detail = await getAlbumDetail(a.id);
    const tracks = detail?.tracks?.data ?? [];
    // Every track carries its album's type and size. Calling each one a
    // one-track song made album cuts score like singles (1.0 in strict mode).
    const trackCount = a.nb_tracks ?? detail?.nb_tracks ?? (tracks.length || undefined);
    const kind = deezerKind(a.record_type ?? detail?.record_type, trackCount);

    if (!tracks.length) {
      // No track data: emit album-level evidence as a fallback so we don't lose the release entirely
      out.push({
        artist_id: artist.id,
        source_type: 'deezer',
        source_key: `album:${a.id}`,
        source_url: a.link ?? `https://www.deezer.com/album/${a.id}`,
        published_at: a.release_date ?? null,
        raw_title: a.title,
        extracted_fields: {
          release_kind: kind,
          track_count: trackCount,
          release_date: a.release_date,
          image_url: a.cover_medium ?? a.cover_big,
          upc: detail?.upc,
        },
      });
      continue;
    }

    for (const t of tracks) {
      out.push({
        artist_id: artist.id,
        source_type: 'deezer',
        source_key: `track:${t.id}`,
        source_url: t.link ?? `https://www.deezer.com/track/${t.id}`,
        published_at: a.release_date ?? null,
        raw_title: t.title,
        extracted_fields: {
          release_kind: kind,
          track_count: trackCount,
          duration_seconds: t.duration,
          release_date: a.release_date,
          album_name: a.title,
          image_url: a.cover_medium ?? a.cover_big,
          preview_url: t.preview || undefined, // Deezer sends "" for tracks not out yet
          isrc: t.isrc,
        },
      });
    }
  }
  return out;
}
