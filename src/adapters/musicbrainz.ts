import { fetchWithRetry, sleep, normalizeArtistName } from '../util.js';
import { userAgent } from '../config.js';
import type { ArtistRow, RawEvidence, ReleaseKind } from '../types.js';

const BASE = 'https://musicbrainz.org/ws/2';

// Each call books the next free slot before it sleeps, so callers waiting at
// the same time go out 1.1 s apart instead of together.
let nextSlotAt = 0;
async function gate(): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, nextSlotAt);
  nextSlotAt = at + 1100;
  if (at > now) await sleep(at - now);
}

async function mbGet<T>(pathname: string, params: Record<string, string>): Promise<T> {
  await gate();
  const url = new URL(`${BASE}${pathname}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set('fmt', 'json');
  const res = await fetchWithRetry(url.toString(), {
    headers: { 'User-Agent': userAgent(), Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`MusicBrainz ${pathname} -> ${res.status}`);
  return (await res.json()) as T;
}

export interface MbArtistHit {
  id: string;
  name: string;
  score?: number;
  country?: string;
  disambiguation?: string;
  'sort-name'?: string;
}

export async function searchArtists(query: string, limit = 8): Promise<MbArtistHit[]> {
  type Resp = { artists?: MbArtistHit[] };
  const r = await mbGet<Resp>('/artist', { query, limit: String(limit) });
  return r.artists ?? [];
}

interface MbReleaseGroup {
  id: string;
  title: string;
  'primary-type'?: string;
  'secondary-types'?: string[];
  'first-release-date'?: string;
}

export async function listReleaseGroups(artistMbid: string, sinceDate?: string): Promise<MbReleaseGroup[]> {
  type Resp = { 'release-groups'?: MbReleaseGroup[] };
  const all: MbReleaseGroup[] = [];
  let offset = 0;
  const limit = 100;
  for (let i = 0; i < 4; i++) {
    const r = await mbGet<Resp>('/release-group', {
      artist: artistMbid,
      limit: String(limit),
      offset: String(offset),
    });
    const batch = r['release-groups'] ?? [];
    for (const rg of batch) {
      if (!sinceDate || (rg['first-release-date'] && rg['first-release-date'] >= sinceDate)) {
        all.push(rg);
      }
    }
    if (batch.length < limit) break;
    offset += limit;
  }
  return all;
}

interface MbRecording {
  id: string;
  title: string;
  length?: number;
  isrcs?: string[];
}

export async function getRecording(recordingMbid: string): Promise<MbRecording> {
  return mbGet<MbRecording>(`/recording/${recordingMbid}`, { inc: 'isrcs+artist-credits' });
}

function mapKind(primary?: string, secondary?: string[]): ReleaseKind {
  const s = (secondary ?? []).map((x) => x.toLowerCase());
  if (s.includes('compilation')) return 'compilation';
  switch ((primary ?? '').toLowerCase()) {
    case 'single': return 'single';
    case 'ep': return 'ep';
    case 'album': return 'album';
    default: return 'unknown';
  }
}

// --- Label support: browse releases put out by a label MBID -----------------

export interface MbLabelHit {
  id: string;
  name: string;
  country?: string;
  disambiguation?: string;
  'label-code'?: number;
}

export async function searchLabels(query: string, limit = 6): Promise<MbLabelHit[]> {
  type Resp = { labels?: MbLabelHit[] };
  const r = await mbGet<Resp>('/label', { query, limit: String(limit) });
  return r.labels ?? [];
}

interface MbLabelRelease {
  id: string;
  title: string;
  date?: string;
  'release-group'?: {
    id: string;
    'primary-type'?: string;
    'secondary-types'?: string[];
    'first-release-date'?: string;
  };
  'artist-credit'?: { name?: string; artist?: { name?: string } }[];
}

/**
 * Evidence for a followed LABEL: browse the label's releases, dedupe to
 * release-groups, and credit each with its artist name in the title so the
 * feed reads "Artist - Title". Capped at 2 pages (200 releases) per poll.
 */
export async function fetchEvidenceForLabel(label: ArtistRow): Promise<RawEvidence[]> {
  if (!label.musicbrainz_id) return [];
  type Resp = { releases?: MbLabelRelease[] };
  const seen = new Map<string, RawEvidence>();
  let offset = 0;
  const limit = 100;
  for (let i = 0; i < 2; i++) {
    const r = await mbGet<Resp>('/release', {
      label: label.musicbrainz_id,
      inc: 'release-groups+artist-credits',
      limit: String(limit),
      offset: String(offset),
    });
    const batch = r.releases ?? [];
    for (const rel of batch) {
      const rg = rel['release-group'];
      const rgId = rg?.id ?? rel.id;
      if (seen.has(rgId)) continue;
      const credit = (rel['artist-credit'] ?? [])
        .map((c) => c.name ?? c.artist?.name ?? '')
        .filter(Boolean)
        .join(', ');
      const date = rg?.['first-release-date'] ?? rel.date ?? null;
      seen.set(rgId, {
        artist_id: label.id,
        source_type: 'musicbrainz',
        source_key: `label:${label.musicbrainz_id}:rg:${rgId}`,
        source_url: `https://musicbrainz.org/release-group/${rgId}`,
        published_at: date,
        raw_title: credit ? `${credit} - ${rel.title}` : rel.title,
        extracted_fields: {
          release_kind: mapKind(rg?.['primary-type'], rg?.['secondary-types']),
          release_date: date ?? undefined,
          image_url: `https://coverartarchive.org/release-group/${rgId}/front-250`,
        },
      });
    }
    if (batch.length < limit) break;
    offset += limit;
  }
  return Array.from(seen.values());
}

export async function fetchEvidenceForArtist(
  artist: ArtistRow,
  sinceDate?: string,
): Promise<RawEvidence[]> {
  if (!artist.musicbrainz_id) return [];
  if (artist.entity_type === 'label') return fetchEvidenceForLabel(artist);
  const groups = await listReleaseGroups(artist.musicbrainz_id, sinceDate);
  return groups.map((rg) => ({
    artist_id: artist.id,
    source_type: 'musicbrainz' as const,
    source_key: rg.id,
    source_url: `https://musicbrainz.org/release-group/${rg.id}`,
    published_at: rg['first-release-date'] ?? null,
    raw_title: rg.title,
    extracted_fields: {
      release_kind: mapKind(rg['primary-type'], rg['secondary-types']),
      release_date: rg['first-release-date'],
      image_url: `https://coverartarchive.org/release-group/${rg.id}/front-250`,
    },
  }));
}

export async function resolveArtistByMbid(mbid: string): Promise<MbArtistHit | null> {
  try {
    return await mbGet<MbArtistHit>(`/artist/${mbid}`, {});
  } catch {
    return null;
  }
}

export function bestMatch(hits: MbArtistHit[], queryName: string): MbArtistHit | null {
  if (!hits.length) return null;
  const normQ = normalizeArtistName(queryName);
  const exact = hits.find((h) => normalizeArtistName(h.name) === normQ);
  if (exact) return exact;
  return hits[0];
}

// --- Identity verification: read an artist's verified external links -------

export interface MbExternalIds {
  spotify_id?: string;
  deezer_id?: string;
  itunes_artist_id?: string;
  bandcamp_subdomain?: string;
  homepage?: string;
  urls: string[];
}

function parseExternalIdsFromUrls(urls: string[]): MbExternalIds {
  const out: MbExternalIds = { urls };
  for (const u of urls) {
    let m = /open\.spotify\.com\/artist\/([A-Za-z0-9]+)/.exec(u);
    if (m && !out.spotify_id) out.spotify_id = m[1];
    m = /deezer\.com\/(?:[a-z]{2}\/)?artist\/(\d+)/.exec(u);
    if (m && !out.deezer_id) out.deezer_id = m[1];
    // Apple Music / iTunes: numeric artist id is the trailing path segment
    m = /music\.apple\.com\/[^?#]*\/artist\/[^/]+\/(\d+)/.exec(u)
      ?? /itunes\.apple\.com\/[^?#]*\/(?:id)?(\d{6,})/.exec(u);
    if (m && !out.itunes_artist_id) out.itunes_artist_id = m[1];
    m = /^https?:\/\/([a-z0-9-]+)\.bandcamp\.com/i.exec(u);
    if (m && !out.bandcamp_subdomain) out.bandcamp_subdomain = m[1].toLowerCase();
  }
  return out;
}

interface MbUrlRelation {
  type?: string;
  url?: { resource?: string };
}

/** Fetch the verified external links MusicBrainz holds for an artist MBID. */
export async function getArtistExternalIds(mbid: string): Promise<MbExternalIds | null> {
  try {
    const r = await mbGet<{ relations?: MbUrlRelation[] }>(`/artist/${mbid}`, { inc: 'url-rels' });
    const urls = (r.relations ?? [])
      .map((rel) => rel.url?.resource)
      .filter((x): x is string => !!x);
    return parseExternalIdsFromUrls(urls);
  } catch {
    return null;
  }
}

/**
 * Given a streaming/profile URL (Spotify or Deezer work best: exact, no slug),
 * ask MusicBrainz which artist entity it is linked to. Returns the MBID + name.
 */
export async function lookupArtistByUrl(resourceUrl: string): Promise<{ mbid: string; name: string } | null> {
  try {
    const r = await mbGet<{ relations?: { artist?: { id: string; name: string } }[] }>(
      '/url',
      { resource: resourceUrl, inc: 'artist-rels' },
    );
    const rel = (r.relations ?? []).find((x) => x.artist?.id);
    if (!rel?.artist) return null;
    return { mbid: rel.artist.id, name: rel.artist.name };
  } catch {
    return null;
  }
}
