import { db } from './db.js';
import { normalizeArtistName, normalizeTitle, safeHttpUrl } from './util.js';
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

  if (spotify.isAvailable()) {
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
 * Same title (after normalizeTitle) and same artist. Songs prefer a track,
 * singles and albums prefer an album of that type, then any match.
 */
export function pickReleaseMatch(
  hits: spotify.SpotifyReleaseHit[],
  title: string,
  artistName: string,
  artistSpotifyId: string | null,
  kind: string,
): spotify.SpotifyReleaseHit | null {
  const wantTitle = normalizeTitle(title);
  const wantArtist = normalizeArtistName(artistName);
  const same = hits.filter((h) => normalizeTitle(h.name) === wantTitle && h.artists.some((a) =>
    artistSpotifyId ? a.id === artistSpotifyId : normalizeArtistName(a.name) === wantArtist));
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

/**
 * Give artists that have no Spotify ID the one Spotify artist with exactly
 * their name. Several Spotify artists with that name, or an ID another artist
 * already holds: the artist is left alone.
 *
 * A newly linked artist's Spotify catalog is fetched and ingested right away,
 * then muted like a new artist's catalog (baselineArtist), so its older
 * releases never go out as notifications. If that fetch fails, the link is
 * undone and the next start tries again.
 */
export async function linkMissingSpotifyArtists(): Promise<{ linked: string[]; skipped: string[] }> {
  const linked: string[] = [];
  const skipped: string[] = [];
  if (!spotify.isAvailable()) return { linked, skipped };
  const artists = db.prepare(`
    SELECT * FROM artists
    WHERE spotify_id IS NULL AND status = 'active' AND COALESCE(entity_type, 'artist') = 'artist'
  `).all() as ArtistRow[];
  for (const artist of artists) {
    try {
      const want = normalizeArtistName(artist.canonical_name);
      const hits = (await spotify.searchArtists(artist.canonical_name, 10))
        .filter((h) => normalizeArtistName(h.name) === want);
      const taken = hits.length === 1
        && db.prepare('SELECT 1 FROM artists WHERE spotify_id = ?').get(hits[0].id);
      if (hits.length !== 1 || taken) {
        skipped.push(artist.canonical_name);
        continue;
      }
      const spotifyId = hits[0].id;
      // Mark this artist's Spotify poll as just run before saving the ID, so the
      // scheduler can't poll it (and notify) while the catalog below is fetched.
      const lastRunKey = `lastrun:spotify:${artist.id}`;
      db.prepare(
        `INSERT INTO adapter_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
      ).run(lastRunKey, String(Date.now()));
      db.prepare('UPDATE artists SET spotify_id = ? WHERE id = ?').run(spotifyId, artist.id);
      let evidence;
      try {
        evidence = await spotify.fetchEvidenceForArtist({ ...artist, spotify_id: spotifyId });
      } catch (err) {
        db.prepare('UPDATE artists SET spotify_id = NULL WHERE id = ?').run(artist.id);
        db.prepare('DELETE FROM adapter_state WHERE key = ?').run(lastRunKey);
        throw err;
      }
      // No await between these: a notification dispatch cannot run in between.
      ingestEvidence(evidence);
      db.prepare('UPDATE artists SET notify_baseline_at = NULL WHERE id = ?').run(artist.id);
      baselineArtist(artist.id);
      linked.push(artist.canonical_name);
    } catch (err) {
      console.warn(`[spotify] could not link ${artist.canonical_name}:`, (err as Error).message);
      skipped.push(artist.canonical_name);
    }
  }
  if (linked.length) console.log(`[spotify] linked ${linked.length} artist(s) by exact name: ${linked.join(', ')}`);
  return { linked, skipped };
}
