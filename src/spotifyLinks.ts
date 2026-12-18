import { db } from './db.js';
import { safeHttpUrl, sameArtistName, sameTitle, titleKey } from './util.js';
import * as spotify from './adapters/spotify.js';
import { ingestEvidence } from './pipeline/ingest.js';
import { baselineArtist } from './notifications/sender.js';
import type { ArtistRow, ReleaseRow } from './types.js';

const isSpotifyUrl = (u: string | null | undefined): u is string =>
  !!u && /^https:\/\/open\.spotify\.com\//.test(u);

/** Spotify's own search page: opens the Spotify app on phones that have it. */
export function spotifySearchUrl(artistName: string, title: string): string {
  return `https://open.spotify.com/search/${encodeURIComponent(`${artistName} ${title}`.trim())}`;
}

/** How long a click or an alert waits for Spotify's search before using another link. */
let searchTimeoutMs = 5_000;
/** For tests. */
export function setSearchTimeout(ms: number): void { searchTimeoutMs = ms; }

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer after ${ms} ms`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/**
 * Where a release's "Listen" link goes. Its Spotify page when there is one:
 * 1. a link saved earlier (releases.spotify_url), or the release's own link if
 *    it came from Spotify;
 * 2. the link of Spotify evidence attached to the release;
 * 3. a Spotify search for "title artist" that returns the same title by the
 *    same artist (by Spotify ID when the artist has one, by name otherwise).
 * A link found by 2 or 3 is saved. When Spotify has no exact match, is off or
 * paused, or doesn't answer in time, `exact` is false and nothing is saved, so
 * a later click can try again. The link is then:
 * 4. the one the free sources gave (canonical_url: Deezer, Apple, Bandcamp,
 *    MusicBrainz);
 * 5. only when the release has no link at all, a Spotify search page.
 */
export async function resolveListenUrl(releaseId: number): Promise<{ url: string; exact: boolean } | null> {
  const rel = db.prepare(`
    SELECT r.*, a.canonical_name AS artist_name, a.spotify_id AS artist_spotify_id
    FROM releases r JOIN artists a ON a.id = r.artist_id WHERE r.id = ?
  `).get(releaseId) as (ReleaseRow & { artist_name: string; artist_spotify_id: string | null }) | undefined;
  if (!rel) return null;

  if (isSpotifyUrl(rel.spotify_url)) return { url: rel.spotify_url, exact: true };
  if (isSpotifyUrl(rel.canonical_url)) return { url: rel.canonical_url, exact: true };

  const save = (url: string) => {
    db.prepare('UPDATE releases SET spotify_url = ? WHERE id = ?').run(url, releaseId);
    return { url, exact: true };
  };

  const ev = db.prepare(`
    SELECT source_url FROM evidence
    WHERE release_id = ? AND source_type = 'spotify' AND source_url LIKE 'https://open.spotify.com/%'
    ORDER BY id LIMIT 1
  `).get(releaseId) as { source_url: string } | undefined;
  if (ev && safeHttpUrl(ev.source_url)) return save(ev.source_url);

  if (spotify.isAvailable('search')) {
    try {
      const hits = await withTimeout(spotify.searchRelease(rel.artist_name, rel.display_title), searchTimeoutMs);
      const match = pickReleaseMatch(hits, rel.display_title, rel.artist_name, rel.artist_spotify_id, rel.release_kind);
      if (match) return save(match.url);
    } catch (err) {
      console.warn(`[spotify] listen link for release ${releaseId}:`, (err as Error).message);
    }
  }
  return { url: safeHttpUrl(rel.canonical_url) ?? spotifySearchUrl(rel.artist_name, rel.display_title), exact: false };
}

/**
 * Same title (sameTitle) and same artist. Songs prefer a track,
 * singles and albums prefer an album of that type, then any match.
 */
export function pickReleaseMatch(
  hits: spotify.SpotifyReleaseHit[],
  title: string,
  artistName: string,
  artistSpotifyId: string | null,
  kind: string,
): spotify.SpotifyReleaseHit | null {
  const same = hits.filter((h) => sameTitle(h.name, title) && h.artists.some((a) =>
    artistSpotifyId ? a.id === artistSpotifyId : sameArtistName(a.name, artistName)));
  const rank = (h: spotify.SpotifyReleaseHit): number => {
    if (kind === 'song') return h.type === 'track' ? 0 : 1;
    if (kind === 'single' || kind === 'album' || kind === 'compilation') {
      if (h.type === 'album' && h.album_type === kind) return 0;
      return h.type === 'album' ? 1 : 2;
    }
    return 0;
  };
  return same.sort((a, b) => rank(a) - rank(b))[0] ?? null;
}

// --- Linking artists to Spotify ----------------------------------------------

/** The try failed: again after an hour. */
const RETRY_MS = 60 * 60_000;
/** No match, or several and none clearly right: again after a day, since each try takes several requests of a small quota. */
const NO_MATCH_RETRY_MS = 24 * 60 * 60_000;

const nextTryKey = (artistId: number) => `spotifylink:next:${artistId}`;

function setState(key: string, value: string): void {
  db.prepare(
    `INSERT INTO adapter_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
  ).run(key, value);
}

export type SpotifyArtistMatch =
  | { status: 'found'; spotifyId: string }
  | { status: 'none' }
  | { status: 'ambiguous'; candidates: number };

/** Titles searched to tell same-name artists apart, or to find one the name search misses. */
const TITLES_SEARCHED = 4;

/** For each Spotify artist with this name: how many of `titles` a release search credits to it. */
async function creditedOn(artist: ArtistRow, titles: string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (const title of titles) {
    const ids = new Set<string>();
    for (const hit of await spotify.searchRelease(artist.canonical_name, title)) {
      if (!sameTitle(hit.name, title)) continue;
      for (const a of hit.artists) if (sameArtistName(a.name, artist.canonical_name)) ids.add(a.id);
    }
    for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

/**
 * The Spotify artist for `artist`, by exact name (sameArtistName). When the
 * artist search gives several, or none (it often misses small artists behind
 * famous near-namesakes: "VANÈS" returns only Vanessas), the newest known
 * titles are searched, and the same-name artist credited on the most of them
 * wins, if no other ties it. IDs another artist already holds are left out.
 * Only searches are used: the quota for artists' albums is needed for polling.
 */
export async function findSpotifyArtist(artist: ArtistRow): Promise<SpotifyArtistMatch> {
  const isHeld = db.prepare('SELECT 1 FROM artists WHERE spotify_id = ? AND id != ?');
  const hits = (await spotify.searchArtists(artist.canonical_name, 10))
    .filter((h) => sameArtistName(h.name, artist.canonical_name) && !isHeld.get(h.id, artist.id));
  if (hits.length === 1) return { status: 'found', spotifyId: hits[0].id };

  const titles = new Map<string, string>();
  for (const r of db.prepare(`
    SELECT display_title FROM releases WHERE artist_id = ? AND state != 'discarded'
    ORDER BY COALESCE(release_date, first_seen_at) DESC
  `).all(artist.id) as { display_title: string }[]) {
    const key = titleKey(r.display_title);
    if (!titles.has(key)) titles.set(key, r.display_title);
    if (titles.size === TITLES_SEARCHED) break;
  }
  const ranked = [...await creditedOn(artist, [...titles.values()])]
    .filter(([id]) => !isHeld.get(id, artist.id))
    .sort((a, b) => b[1] - a[1]);
  const [best, second] = ranked;
  if (best && best[1] > (second?.[1] ?? 0)) return { status: 'found', spotifyId: best[0] };
  const candidates = Math.max(hits.length, ranked.length);
  return candidates ? { status: 'ambiguous', candidates } : { status: 'none' };
}

/**
 * Save `spotifyId` on the artist, then fetch, ingest and mute its Spotify
 * catalog like a new artist's (baselineArtist), so its older releases never
 * go out as notifications. The artist's Spotify poll is marked as run before
 * the ID is saved, so the scheduler can't poll it (and notify) meanwhile. If
 * the catalog fetch fails, the link is undone and the error thrown, unless it
 * failed because Spotify is paused: then the link is kept, and the scheduler
 * fetches the catalog later and mutes it (isFirstCatalog).
 */
export async function linkArtistToSpotify(artistId: number, spotifyId: string): Promise<void> {
  const artist = db.prepare('SELECT * FROM artists WHERE id = ?').get(artistId) as ArtistRow | undefined;
  if (!artist) throw new Error('artist not found');
  const holder = db.prepare('SELECT canonical_name FROM artists WHERE spotify_id = ? AND id != ?')
    .get(spotifyId, artistId) as { canonical_name: string } | undefined;
  if (holder) throw new Error(`that Spotify artist is already linked to ${holder.canonical_name}`);

  const lastRunKey = `lastrun:spotify:${artistId}`;
  setState(lastRunKey, String(Date.now()));
  const previous = artist.spotify_id;
  db.prepare('UPDATE artists SET spotify_id = ? WHERE id = ?').run(spotifyId, artistId);
  let catalog;
  try {
    catalog = await spotify.fetchEvidenceForArtist({ ...artist, spotify_id: spotifyId });
  } catch (err) {
    db.prepare('DELETE FROM adapter_state WHERE key = ?').run(lastRunKey);
    const firstLink = !db.prepare(`SELECT 1 FROM evidence WHERE artist_id = ? AND source_type = 'spotify'`).get(artistId);
    if (firstLink && !spotify.isAvailable('albums')) return;
    db.prepare('UPDATE artists SET spotify_id = ? WHERE id = ?').run(previous, artistId);
    throw err;
  }
  // No await between these: a notification dispatch cannot run in between.
  ingestEvidence(catalog);
  db.prepare('UPDATE artists SET notify_baseline_at = NULL WHERE id = ?').run(artistId);
  baselineArtist(artistId);
  db.prepare('DELETE FROM adapter_state WHERE key = ?').run(nextTryKey(artistId));
}

const linking = new Set<number>();

/**
 * Link one artist that has no Spotify ID. Run by the scheduler right after
 * each artist's poll, so a new artist is linked within its first sweep and an
 * unlinked one is retried: after a day, or an hour when the try failed.
 * Waits for the artist's first poll (notify_baseline_at), so the catalog that
 * poll ingests is muted before the Spotify one is added. `force` skips the
 * retry delay (per-artist "Check now").
 */
export async function linkArtistIfMissing(
  artistId: number,
  opts: { force?: boolean } = {},
): Promise<'linked' | 'none' | 'ambiguous' | 'waiting' | 'error'> {
  const artist = db.prepare('SELECT * FROM artists WHERE id = ?').get(artistId) as ArtistRow | undefined;
  if (!artist || artist.spotify_id || artist.status !== 'active' || artist.entity_type === 'label') return 'waiting';
  if (!artist.notify_baseline_at || !spotify.isAvailable('search') || linking.has(artistId)) return 'waiting';
  if (!opts.force) {
    const next = db.prepare('SELECT value FROM adapter_state WHERE key = ?').get(nextTryKey(artistId)) as { value: string } | undefined;
    if (next && Number(next.value) > Date.now()) return 'waiting';
  }
  linking.add(artistId);
  try {
    const match = await findSpotifyArtist(artist);
    if (match.status === 'found') {
      await linkArtistToSpotify(artistId, match.spotifyId);
      console.log(`[spotify] linked ${artist.canonical_name} to Spotify artist ${match.spotifyId}`);
      return 'linked';
    }
    setState(nextTryKey(artistId), String(Date.now() + NO_MATCH_RETRY_MS));
    return match.status;
  } catch (err) {
    console.warn(`[spotify] could not link ${artist.canonical_name}:`, (err as Error).message);
    setState(nextTryKey(artistId), String(Date.now() + RETRY_MS));
    return 'error';
  } finally {
    linking.delete(artistId);
  }
}

/** linkArtistIfMissing for every active artist without a Spotify ID. */
export async function linkMissingSpotifyArtists(opts: { force?: boolean } = {}): Promise<{ linked: string[]; skipped: string[] }> {
  const linked: string[] = [];
  const skipped: string[] = [];
  const artists = db.prepare(`
    SELECT id, canonical_name FROM artists
    WHERE spotify_id IS NULL AND status = 'active' AND COALESCE(entity_type, 'artist') = 'artist'
  `).all() as { id: number; canonical_name: string }[];
  for (const a of artists) {
    const r = await linkArtistIfMissing(a.id, opts);
    (r === 'linked' ? linked : skipped).push(a.canonical_name);
  }
  return { linked, skipped };
}

/** Spotify artist ID from an open.spotify.com URL, a spotify: URI or a bare ID. */
export function parseSpotifyArtistId(input: string): string | null {
  const s = input.trim();
  const m = /open\.spotify\.com\/(?:intl-[a-z]{2}\/)?artist\/([A-Za-z0-9]{22})/.exec(s)
    ?? /^spotify:artist:([A-Za-z0-9]{22})$/.exec(s)
    ?? /^([A-Za-z0-9]{22})$/.exec(s);
  return m ? m[1] : null;
}
