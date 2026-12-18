import { db } from './db.js';
import { cleanText, normalizeArtistName, safeHttpUrl } from './util.js';
import * as mb from './adapters/musicbrainz.js';
import * as itunes from './adapters/itunes.js';
import * as spotify from './adapters/spotify.js';
import * as deezer from './adapters/deezer.js';
import * as rss from './adapters/rss.js';
import * as bandcamp from './adapters/bandcamp.js';
import type { ArtistRow } from './types.js';

export interface ArtistSearchResult {
  query: string;
  musicbrainz: { id: string; name: string; country?: string; disambiguation?: string; image?: string }[];
  spotify: { id: string; name: string; image?: string; url?: string; popularity?: number }[];
  itunes: { id: string; name: string; url?: string; image?: string }[];
  deezer: { id: string; name: string; image?: string; url?: string; nb_album?: number; nb_fan?: number }[];
  bandcamp: { subdomain: string; name: string; image?: string; url: string }[];
  labels: { id: string; name: string; country?: string; disambiguation?: string }[];
  /** Faster Search: labels were not searched; ask /api/search/labels for them. */
  labels_deferred?: boolean;
  /** Faster Search: sources that had not answered within the time budget. */
  timed_out?: string[];
  /** Spotify is paused (quota or rate limit) until this time, so it has no hits. */
  spotify_paused_until?: string;
}

/** Faster Search answers within this budget; a source still pending is left out. */
export const FAST_SEARCH_BUDGET_MS = 1200;

class DeadlineError extends Error {}

/** Settle `p`, or reject with DeadlineError once Date.now() reaches `deadline`. */
function beforeDeadline<T>(p: Promise<T>, deadline: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DeadlineError('deadline')), Math.max(0, deadline - Date.now()));
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

export interface ParsedLookup {
  platform: 'spotify' | 'musicbrainz' | 'itunes' | 'deezer' | 'bandcamp';
  id: string;
}

export function parseDirectLookup(input: string): ParsedLookup | null {
  const s = input.trim();
  // Spotify URL (with or without a language part, like /intl-fr/) or URI
  let m = /open\.spotify\.com\/(?:intl-[a-z-]+\/)?artist\/([A-Za-z0-9]+)/.exec(s)
    ?? /^spotify:artist:([A-Za-z0-9]+)/.exec(s);
  if (m) return { platform: 'spotify', id: m[1] };
  // MusicBrainz URL
  m = /musicbrainz\.org\/artist\/([0-9a-f-]{36})/i.exec(s);
  if (m) return { platform: 'musicbrainz', id: m[1] };
  // Apple Music / iTunes URL: numeric ID is at the end of the path or in ?i=
  m = /(?:music\.apple\.com|itunes\.apple\.com)\/[^?#]*\/artist\/[^/]+\/(\d+)/.exec(s);
  if (m) return { platform: 'itunes', id: m[1] };
  // Deezer URL
  m = /(?:www\.)?deezer\.com\/[a-z]{2}\/artist\/(\d+)/.exec(s)
    ?? /(?:www\.)?deezer\.com\/artist\/(\d+)/.exec(s);
  if (m) return { platform: 'deezer', id: m[1] };
  // Bandcamp URL
  if (/^https?:\/\/[a-z0-9-]+\.bandcamp\.com/i.test(s)) return { platform: 'bandcamp', id: s };
  return null;
}

export async function searchAll(query: string, opts: { fast?: boolean } = {}): Promise<ArtistSearchResult> {
  const r = await runSearch(query, opts);
  // Read after the search, which may be what used up the quota.
  const until = spotify.pausedUntil();
  if (until && !r.spotify.length) r.spotify_paused_until = until;
  return r;
}

async function runSearch(query: string, opts: { fast?: boolean }): Promise<ArtistSearchResult> {
  // If the query is a recognizable platform URL/URI, do a direct lookup instead
  // of a fuzzy name search. That covers indie artists who don't surface in
  // Spotify Search but are reachable by their profile URL.
  const direct = parseDirectLookup(query);
  if (direct) {
    const r = await lookupDirect(direct);
    await enrichWithImages(r);
    return r;
  }
  if (opts.fast) return searchFast(query);

  const [mbHits, spHits, itHits, dzHits, lbHits] = await Promise.allSettled([
    mb.searchArtists(query, 8),
    spotify.searchArtists(query, 8),
    itunes.searchArtists(query, 8),
    deezer.searchArtists(query, 8),
    mb.searchLabels(query, 6),
  ]);

  const result: ArtistSearchResult = {
    query,
    musicbrainz: mbHits.status === 'fulfilled'
      ? mbHits.value.map((h) => ({ id: h.id, name: h.name, country: h.country, disambiguation: h.disambiguation }))
      : [],
    spotify: spHits.status === 'fulfilled'
      ? spHits.value.map((h) => ({ id: h.id, name: h.name, image: h.images?.[0]?.url, url: h.external_urls?.spotify, popularity: h.popularity }))
      : [],
    itunes: itHits.status === 'fulfilled'
      ? itHits.value.map((h) => ({ id: String(h.artistId), name: h.artistName, url: h.artistLinkUrl }))
      : [],
    deezer: dzHits.status === 'fulfilled'
      ? dzHits.value.map((h) => ({ id: String(h.id), name: h.name, image: h.picture_medium ?? h.picture_big, url: h.link, nb_album: h.nb_album, nb_fan: h.nb_fan }))
      : [],
    bandcamp: [],
    labels: lbHits.status === 'fulfilled'
      ? lbHits.value.map((h) => ({ id: h.id, name: h.name, country: h.country, disambiguation: h.disambiguation }))
      : [],
  };
  await enrichWithImages(result);
  return result;
}

/**
 * Faster Search: the same name search without its slow parts.
 * - No iTunes. The adapter keeps 3.5 s between calls (Apple's ~20 calls/min),
 *   and a search made two calls (search, then album covers for images), so it
 *   alone held every search for 3.5 s or more.
 * - No label search. It is a second MusicBrainz call, which has to wait 1.1 s
 *   after the artist call; the page fetches labels from /api/search/more.
 * - Every source has FAST_SEARCH_BUDGET_MS to answer. One still pending is
 *   left out and named in `timed_out`, so a slow source never holds the rest.
 *   MusicBrainz is the usual one (its 1.1 s gap makes back-to-back searches
 *   queue): the page then gets its hits from /api/search/more, which reuses
 *   the call already made instead of spending another one.
 * MusicBrainz hits get images from Spotify, then by name from Deezer.
 */
async function searchFast(query: string): Promise<ArtistSearchResult> {
  const deadline = Date.now() + FAST_SEARCH_BUDGET_MS;
  const timedOut: string[] = [];
  async function settle<T>(source: string, p: Promise<T>, fallback: T): Promise<T> {
    try {
      return await beforeDeadline(p, deadline);
    } catch (err) {
      if (err instanceof DeadlineError) timedOut.push(source);
      return fallback;
    }
  }

  // Images are optional: stop waiting for them a little before the deadline
  // so the MusicBrainz hits themselves still make it into the answer.
  const mbWithImages = mbArtistSearch(query).then((hits) => withSpotifyImages(hits, deadline - 100));

  const [musicbrainz, spHits, dzHits] = await Promise.all([
    settle('musicbrainz', mbWithImages, []),
    settle('spotify', spotify.searchArtists(query, 8), []),
    settle('deezer', deezer.searchArtists(query, 8), []),
  ]);

  const result: ArtistSearchResult = {
    query,
    musicbrainz,
    spotify: spHits.map((h) => ({ id: h.id, name: h.name, image: h.images?.[0]?.url, url: h.external_urls?.spotify, popularity: h.popularity })),
    itunes: [],
    deezer: dzHits.map((h) => ({ id: String(h.id), name: h.name, image: h.picture_medium ?? h.picture_big, url: h.link, nb_album: h.nb_album, nb_fan: h.nb_fan })),
    bandcamp: [],
    labels: [],
    labels_deferred: true,
    timed_out: timedOut,
  };
  const dzByName = new Map<string, string>();
  for (const h of result.deezer) if (h.image) dzByName.set(h.name.toLowerCase(), h.image);
  for (const h of result.musicbrainz) {
    if (!h.image) h.image = dzByName.get(h.name.toLowerCase());
  }
  return result;
}

type MbHit = ArtistSearchResult['musicbrainz'][number];

// MusicBrainz artist searches made by Faster Search, kept a few minutes so
// /api/search/more can pick up a call that missed the deadline.
const MB_SEARCH_TTL_MS = 5 * 60_000;
const mbSearches = new Map<string, { at: number; hits: Promise<MbHit[]> }>();

function mbArtistSearch(query: string): Promise<MbHit[]> {
  const key = query.trim().toLowerCase();
  const now = Date.now();
  for (const [k, v] of mbSearches) if (now - v.at > MB_SEARCH_TTL_MS) mbSearches.delete(k);
  const cached = mbSearches.get(key);
  if (cached) return cached.hits;
  const hits = mb.searchArtists(query, 8).then((list) => list.map((h) => ({
    id: h.id, name: h.name, country: h.country, disambiguation: h.disambiguation,
  })));
  // A failed call is not kept: the next search tries again.
  hits.catch(() => mbSearches.delete(key));
  mbSearches.set(key, { at: now, hits });
  return hits;
}

/** Copies of `hits` with Spotify artist images, looked up until `deadline`. */
async function withSpotifyImages(hits: MbHit[], deadline: number): Promise<MbHit[]> {
  const out = hits.map((h) => ({ ...h }));
  await beforeDeadline(Promise.allSettled(out.map(async (h) => {
    const sp = await spotify.searchArtists(h.name, 3);
    const lower = h.name.toLowerCase();
    const img = (sp.find((s) => s.name.toLowerCase() === lower) ?? sp[0])?.images?.[0]?.url;
    if (img) h.image = img;
  })), deadline).catch(() => {});
  return out;
}

/**
 * The parts Faster Search leaves for later: labels, and the MusicBrainz
 * artists when they missed the deadline (`withArtists`). A part whose
 * search failed comes back as null, so the page can say so for that part.
 */
export async function searchMore(query: string, withArtists: boolean): Promise<{
  labels: ArtistSearchResult['labels'] | null;
  musicbrainz?: MbHit[] | null;
}> {
  // Both are awaited together: a failure in one must not leave the other
  // as an unhandled rejection. The label call queues behind the artist call
  // in the MusicBrainz gate, so it still gets one call at a time.
  const [artists, labels] = await Promise.allSettled([
    withArtists ? mbArtistSearch(query).then((hits) => withSpotifyImages(hits, Date.now() + 1500)) : Promise.resolve(undefined),
    mb.searchLabels(query, 6),
  ]);
  return {
    labels: labels.status === 'fulfilled'
      ? labels.value.map((h) => ({ id: h.id, name: h.name, country: h.country, disambiguation: h.disambiguation }))
      : null,
    ...(withArtists ? { musicbrainz: artists.status === 'fulfilled' ? artists.value ?? null : null } : {}),
  };
}

/**
 * Fill in real artist artwork for MusicBrainz/iTunes hits where the platform
 * itself exposes none. MB hits get cross-referenced against Spotify by name;
 * iTunes hits get the cover of their first album via a single batched lookup.
 */
async function enrichWithImages(result: ArtistSearchResult): Promise<void> {
  const tasks: Promise<unknown>[] = [];

  // iTunes: one batched album lookup for every iTunes hit
  const missingItunes = result.itunes.filter((h) => !h.image);
  if (missingItunes.length) {
    tasks.push((async () => {
      try {
        const map = await itunes.getArtistImagesBulk(missingItunes.map((h) => h.id));
        for (const h of missingItunes) {
          const img = map.get(h.id);
          if (img) h.image = img;
        }
      } catch { /* best-effort */ }
    })());
  }

  // MusicBrainz: try Spotify cross-reference first (richer images), then fall
  // back to a name-match against the iTunes hits already enriched in this same
  // response. The fallback is zero-cost and works even when Spotify is blocked
  // by dev-mode Premium restrictions.
  const missingMb = result.musicbrainz.filter((h) => !h.image).slice(0, 8);
  if (missingMb.length) {
    tasks.push(Promise.allSettled(missingMb.map(async (h) => {
      try {
        const hits = await spotify.searchArtists(h.name, 3);
        const lower = h.name.toLowerCase();
        const match = hits.find((s) => s.name.toLowerCase() === lower) ?? hits[0];
        const img = match?.images?.[0]?.url;
        if (img) h.image = img;
      } catch { /* silent */ }
    })));
  }

  await Promise.all(tasks);

  // Final fallback: copy the image from any iTunes hit whose name matches a
  // MusicBrainz hit (case-insensitive). Catches the common case where the same
  // artist appears in both sources and Spotify is unavailable.
  const itByName = new Map<string, string>();
  for (const h of result.itunes) {
    if (h.image) itByName.set(h.name.toLowerCase(), h.image);
  }
  for (const h of result.musicbrainz) {
    if (h.image) continue;
    const img = itByName.get(h.name.toLowerCase());
    if (img) h.image = img;
  }
}

async function lookupDirect(d: ParsedLookup): Promise<ArtistSearchResult> {
  const empty: ArtistSearchResult = {
    query: `${d.platform}:${d.id}`,
    musicbrainz: [], spotify: [], itunes: [], deezer: [], bandcamp: [], labels: [],
  };
  if (d.platform === 'spotify') {
    const a = (await spotify.getArtist(d.id)) ?? (await spotify.getArtistFromPage(d.id));
    if (a) empty.spotify = [{ id: a.id, name: a.name, image: a.images?.[0]?.url, url: a.external_urls?.spotify, popularity: a.popularity }];
  } else if (d.platform === 'musicbrainz') {
    const a = await mb.resolveArtistByMbid(d.id);
    if (a) empty.musicbrainz = [{ id: a.id, name: a.name, country: a.country, disambiguation: a.disambiguation }];
  } else if (d.platform === 'itunes') {
    const a = await itunes.getArtist(d.id);
    if (a) empty.itunes = [{ id: String(a.artistId), name: a.artistName, url: a.artistLinkUrl }];
  } else if (d.platform === 'deezer') {
    const a = await deezer.getArtist(d.id);
    if (a) empty.deezer = [{ id: String(a.id), name: a.name, image: a.picture_medium ?? a.picture_big, url: a.link, nb_album: a.nb_album, nb_fan: a.nb_fan }];
  } else if (d.platform === 'bandcamp') {
    const a = await bandcamp.lookupBandcamp(d.id);
    if (a) empty.bandcamp = [{ subdomain: a.subdomain, name: a.name, image: a.image, url: a.url }];
  }
  return empty;
}

export interface ArtistCreateInput {
  canonical_name: string;
  musicbrainz_id?: string | null;
  spotify_id?: string | null;
  itunes_artist_id?: string | null;
  deezer_id?: string | null;
  bandcamp_subdomain?: string | null;
  official_site_url?: string | null;
  rss_url?: string | null;
  entity_type?: 'artist' | 'label';
}

function findExistingArtist(input: ArtistCreateInput): ArtistRow | undefined {
  const stmt = db.prepare(`
    SELECT * FROM artists WHERE
      (? IS NOT NULL AND musicbrainz_id = ?) OR
      (? IS NOT NULL AND spotify_id = ?) OR
      (? IS NOT NULL AND itunes_artist_id = ?) OR
      (? IS NOT NULL AND deezer_id = ?) OR
      (? IS NOT NULL AND bandcamp_subdomain = ?)
    LIMIT 1
  `);
  return stmt.get(
    input.musicbrainz_id, input.musicbrainz_id,
    input.spotify_id, input.spotify_id,
    input.itunes_artist_id, input.itunes_artist_id,
    input.deezer_id, input.deezer_id,
    input.bandcamp_subdomain, input.bandcamp_subdomain,
  ) as ArtistRow | undefined;
}

export async function upsertArtist(input: ArtistCreateInput): Promise<ArtistRow> {
  input = {
    ...input,
    canonical_name: cleanText(input.canonical_name),
    // Site and feed links end up in the UI; keep only http(s).
    official_site_url: safeHttpUrl(input.official_site_url),
    rss_url: safeHttpUrl(input.rss_url),
  };
  const existing = findExistingArtist(input);
  if (existing) {
    db.prepare(`
      UPDATE artists SET
        canonical_name = COALESCE(@canonical_name, canonical_name),
        musicbrainz_id = COALESCE(musicbrainz_id, @musicbrainz_id),
        spotify_id = COALESCE(spotify_id, @spotify_id),
        itunes_artist_id = COALESCE(itunes_artist_id, @itunes_artist_id),
        deezer_id = COALESCE(deezer_id, @deezer_id),
        bandcamp_subdomain = COALESCE(bandcamp_subdomain, @bandcamp_subdomain),
        official_site_url = COALESCE(official_site_url, @official_site_url),
        rss_url = COALESCE(rss_url, @rss_url),
        updated_at = datetime('now')
      WHERE id = @id
    `).run({
      id: existing.id,
      canonical_name: input.canonical_name,
      musicbrainz_id: input.musicbrainz_id ?? null,
      spotify_id: input.spotify_id ?? null,
      itunes_artist_id: input.itunes_artist_id ?? null,
      deezer_id: input.deezer_id ?? null,
      bandcamp_subdomain: input.bandcamp_subdomain ?? null,
      official_site_url: input.official_site_url ?? null,
      rss_url: input.rss_url ?? null,
    });
    await enrichArtist(existing.id);
    return db.prepare('SELECT * FROM artists WHERE id = ?').get(existing.id) as ArtistRow;
  }

  const r = db.prepare(`
    INSERT INTO artists (canonical_name, normalized_name, musicbrainz_id, spotify_id, itunes_artist_id, deezer_id, bandcamp_subdomain, official_site_url, rss_url, entity_type)
    VALUES (@canonical_name, @normalized_name, @musicbrainz_id, @spotify_id, @itunes_artist_id, @deezer_id, @bandcamp_subdomain, @official_site_url, @rss_url, @entity_type)
  `).run({
    canonical_name: input.canonical_name,
    normalized_name: normalizeArtistName(input.canonical_name),
    musicbrainz_id: input.musicbrainz_id ?? null,
    spotify_id: input.spotify_id ?? null,
    itunes_artist_id: input.itunes_artist_id ?? null,
    deezer_id: input.deezer_id ?? null,
    bandcamp_subdomain: input.bandcamp_subdomain ?? null,
    official_site_url: input.official_site_url ?? null,
    rss_url: input.rss_url ?? null,
    entity_type: input.entity_type ?? 'artist',
  });
  const id = r.lastInsertRowid as number;
  await enrichArtist(id);
  return db.prepare('SELECT * FROM artists WHERE id = ?').get(id) as ArtistRow;
}

async function enrichArtist(artistId: number): Promise<void> {
  const a = db.prepare('SELECT * FROM artists WHERE id = ?').get(artistId) as ArtistRow;
  if (!a) return;

  // Try to discover an RSS feed from the official site
  if (a.official_site_url && !a.rss_url) {
    const feed = await rss.discoverFeedFromHtml(a.official_site_url);
    if (feed) {
      db.prepare('UPDATE artists SET rss_url = ? WHERE id = ?').run(feed, artistId);
    }
  }
}
