import { fetchWithRetry, sleep } from '../util.js';
import type { ArtistRow, RawEvidence, ReleaseKind } from '../types.js';

const SEARCH = 'https://itunes.apple.com/search';
const LOOKUP = 'https://itunes.apple.com/lookup';

let lastCallAt = 0;
async function gate(): Promise<void> {
  // iTunes Search is documented at ~20 calls/min. Be conservative: 1 call / 3.5s.
  const since = Date.now() - lastCallAt;
  if (since < 3500) await sleep(3500 - since);
  lastCallAt = Date.now();
}

interface ItunesResult {
  wrapperType?: string;
  kind?: string;
  artistId?: number;
  collectionId?: number;
  trackId?: number;
  artistName?: string;
  trackName?: string;
  collectionName?: string;
  trackTimeMillis?: number;
  releaseDate?: string;
  trackViewUrl?: string;
  collectionViewUrl?: string;
  isStreamable?: boolean;
  primaryGenreName?: string;
  artworkUrl100?: string;
  artworkUrl60?: string;
  previewUrl?: string;
  /** On a track: the number of tracks in its collection (album). */
  trackCount?: number;
  /** On a collection: 'Album' or 'Compilation'. */
  collectionType?: string;
}

/**
 * The kind of release a track belongs to. iTunes names a single's collection
 * "Title - Single" and an EP's "Title - EP"; anything else with two or more
 * tracks is an album. A one-track collection is a song.
 */
export function itunesKind(r: Pick<ItunesResult, 'collectionName' | 'trackCount' | 'collectionType'>): ReleaseKind {
  const name = r.collectionName ?? '';
  const n = r.trackCount;
  if ((r.collectionType ?? '').toLowerCase() === 'compilation') return 'compilation';
  if (/\s-\sEP$/i.test(name)) return 'ep';
  if (/\s-\sSingle$/i.test(name)) return n == null || n === 1 ? 'song' : 'single';
  if (n === 1) return 'song';
  if (n != null && n >= 2) return 'album';
  return 'unknown';
}

function upscaleArtwork(url: string | undefined): string | undefined {
  if (!url) return undefined;
  return url.replace(/\/(\d+)x(\d+)bb\.jpg$/i, '/300x300bb.jpg');
}

export interface ItunesArtistHit {
  artistId: number;
  artistName: string;
  primaryGenreName?: string;
  artistLinkUrl?: string;
}

/**
 * Batched lookup: given a set of iTunes artist IDs, return the first album's
 * artwork (upscaled) per artist. iTunes doesn't expose artist images directly,
 * so the first album's cover is the closest free proxy.
 */
export async function getArtistImagesBulk(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  await gate();
  const url = new URL(LOOKUP);
  url.searchParams.set('id', ids.join(','));
  url.searchParams.set('entity', 'album');
  url.searchParams.set('limit', '200');
  const res = await fetchWithRetry(url.toString());
  if (!res.ok) return out;
  const json = (await res.json()) as { results?: (ItunesResult & { collectionType?: string; artworkUrl100?: string; artistId?: number })[] };
  for (const item of json.results ?? []) {
    if (item.wrapperType !== 'collection') continue;
    if (!item.artistId || !item.artworkUrl100) continue;
    const key = String(item.artistId);
    if (!out.has(key)) {
      const up = upscaleArtwork(item.artworkUrl100);
      if (up) out.set(key, up);
    }
  }
  return out;
}

export async function getArtist(id: string): Promise<ItunesArtistHit | null> {
  await gate();
  const url = new URL(LOOKUP);
  url.searchParams.set('id', id);
  url.searchParams.set('entity', 'musicArtist');
  const res = await fetchWithRetry(url.toString());
  if (!res.ok) return null;
  const json = (await res.json()) as { results?: ItunesArtistHit[] };
  return json.results?.[0] ?? null;
}

export async function searchArtists(term: string, limit = 8): Promise<ItunesArtistHit[]> {
  await gate();
  const url = new URL(SEARCH);
  url.searchParams.set('term', term);
  url.searchParams.set('media', 'music');
  url.searchParams.set('entity', 'musicArtist');
  url.searchParams.set('limit', String(limit));
  const res = await fetchWithRetry(url.toString());
  if (!res.ok) throw new Error(`iTunes search -> ${res.status}`);
  const json = (await res.json()) as { results?: ItunesArtistHit[] };
  return json.results ?? [];
}

/** The titles of an artist's albums, EPs and singles (up to 200). */
export async function getAlbumTitles(id: string): Promise<string[]> {
  await gate();
  const url = new URL(LOOKUP);
  url.searchParams.set('id', id);
  url.searchParams.set('entity', 'album');
  url.searchParams.set('limit', '200');
  const res = await fetchWithRetry(url.toString());
  if (!res.ok) throw new Error(`iTunes album lookup -> ${res.status}`);
  const json = (await res.json()) as { results?: ItunesResult[] };
  return (json.results ?? [])
    .filter((r) => r.wrapperType === 'collection' && r.collectionName)
    .map((r) => r.collectionName as string);
}

/**
 * Release dates for a set of collection (album) ids, one batched call.
 *
 * Why this exists: iTunes gives a track no `releaseDate` and no `previewUrl`
 * while it is still an unreleased cut on an announced album, so those tracks
 * sat in the feed undated and unplayable. The album (collection) record for the
 * same tracks does carry the announced release date. Apple has published the
 * date; we just were not asking for it.
 */
async function fetchCollectionDates(ids: number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (!ids.length) return out;
  await gate();
  const url = new URL(LOOKUP);
  url.searchParams.set('id', ids.join(','));
  url.searchParams.set('limit', String(ids.length));
  const res = await fetchWithRetry(url.toString());
  if (!res.ok) return out;
  const json = (await res.json()) as { results?: ItunesResult[] };
  for (const item of json.results ?? []) {
    if (item.wrapperType !== 'collection') continue;
    if (!item.collectionId || !item.releaseDate) continue;
    out.set(item.collectionId, item.releaseDate);
  }
  return out;
}

export async function fetchEvidenceForArtist(artist: ArtistRow): Promise<RawEvidence[]> {
  if (!artist.itunes_artist_id) return [];
  await gate();
  const url = new URL(LOOKUP);
  url.searchParams.set('id', artist.itunes_artist_id);
  url.searchParams.set('entity', 'song');
  url.searchParams.set('limit', '50');
  url.searchParams.set('sort', 'recent');
  const res = await fetchWithRetry(url.toString());
  if (!res.ok) throw new Error(`iTunes lookup -> ${res.status}`);
  const json = (await res.json()) as { results?: ItunesResult[] };
  const tracks = (json.results ?? []).filter(
    (r) => r.wrapperType === 'track' && r.kind === 'song' && r.trackId && r.trackName,
  );

  // Tracks with no date of their own borrow their album's, so an announced but
  // unreleased song is dated and upcoming instead of undated and invisible.
  // One extra call per poll, only when something is actually missing a date.
  const missing = [...new Set(
    tracks.filter((r) => !r.releaseDate && r.collectionId).map((r) => r.collectionId as number),
  )].slice(0, 50);
  const albumDates = await fetchCollectionDates(missing);

  const out: RawEvidence[] = [];
  for (const r of tracks) {
    const inherited = r.releaseDate ? undefined : albumDates.get(r.collectionId ?? -1);
    const releaseDate = r.releaseDate ?? inherited;
    out.push({
      artist_id: artist.id,
      source_type: 'itunes',
      source_key: String(r.trackId),
      source_url: r.trackViewUrl ?? null,
      published_at: releaseDate ?? null,
      raw_title: r.trackName as string,
      extracted_fields: {
        // The collection's kind and size, not 'one-track song' for every cut.
        release_kind: itunesKind(r),
        track_count: r.trackCount,
        duration_seconds: r.trackTimeMillis ? Math.round(r.trackTimeMillis / 1000) : undefined,
        release_date: releaseDate,
        release_date_source: inherited ? 'album' : undefined,
        album_name: r.collectionName,
        image_url: upscaleArtwork(r.artworkUrl100),
        preview_url: r.previewUrl,
      },
    });
  }
  return out;
}
