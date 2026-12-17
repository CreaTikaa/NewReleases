import { db } from './db.js';
import { normalizeArtistName, normalizeTitle } from './util.js';
import * as deezer from './adapters/deezer.js';
import * as itunes from './adapters/itunes.js';
import { refreshArtistImage } from './artistImages.js';
import type { ArtistRow } from './types.js';

/**
 * Artists followed from a Spotify search have a Spotify ID and nothing else.
 * When Spotify is down or rate-limited, nothing checks them: no releases, no
 * picture, and "Check" does nothing. Here they get a Deezer and an iTunes ID,
 * found by name and confirmed by release titles, so the other sources cover
 * them too.
 */

/** Tried again a day later when nothing was found. */
const RETRY_MS = 24 * 60 * 60_000;
/** Same-named artists looked at per source (each costs one request). */
const MAX_CANDIDATES = 3;

export interface SourceCandidate { id: string; name: string; titles: string[] }

/** iTunes names singles and EPs "Title - Single" / "Title - EP". */
function titleKey(title: string): string {
  return normalizeTitle(title.replace(/\s+-\s+(single|ep)\s*$/i, ''));
}

/**
 * The candidate that is this artist: exactly the same name, and at least two
 * release titles in common (one when only one is known). Two candidates that
 * both qualify are ambiguous: null.
 */
export function pickSameArtist(name: string, knownTitles: string[], candidates: SourceCandidate[]): string | null {
  const wantName = normalizeArtistName(name);
  const known = new Set(knownTitles.map(titleKey).filter(Boolean));
  if (!known.size) return null;
  const need = Math.min(2, known.size);
  const matches = candidates.filter((c) => {
    if (normalizeArtistName(c.name) !== wantName) return false;
    const shared = new Set(c.titles.map(titleKey).filter((t) => known.has(t)));
    return shared.size >= need;
  });
  return matches.length === 1 ? matches[0].id : null;
}

/** Only Spotify covers this artist: no other source ID at all. */
export function onlySpotify(a: ArtistRow): boolean {
  return a.entity_type === 'artist' && !!a.spotify_id && !a.deezer_id && !a.itunes_artist_id
    && !a.musicbrainz_id && !a.rss_url;
}

async function deezerCandidates(name: string): Promise<SourceCandidate[]> {
  const want = normalizeArtistName(name);
  const hits = (await deezer.searchArtists(name, 10))
    .filter((h) => normalizeArtistName(h.name) === want).slice(0, MAX_CANDIDATES);
  const out: SourceCandidate[] = [];
  for (const h of hits) out.push({ id: String(h.id), name: h.name, titles: await deezer.getAlbumTitles(String(h.id)) });
  return out;
}

async function itunesCandidates(name: string): Promise<SourceCandidate[]> {
  const want = normalizeArtistName(name);
  const hits = (await itunes.searchArtists(name, 10))
    .filter((h) => normalizeArtistName(h.artistName) === want).slice(0, MAX_CANDIDATES);
  const out: SourceCandidate[] = [];
  for (const h of hits) out.push({ id: String(h.artistId), name: h.artistName, titles: await itunes.getAlbumTitles(String(h.artistId)) });
  return out;
}

const FIELD = { deezer: 'deezer_id', itunes: 'itunes_artist_id' } as const;

/**
 * Link a Spotify-only artist to Deezer and iTunes. Needs the releases Spotify
 * already gave (their titles confirm the match), so it does nothing before the
 * first Spotify sync. At most once a day per artist unless `force`. Refreshes
 * the picture after a link. Returns the sources linked.
 */
export async function linkOtherSources(artistId: number, opts: { force?: boolean } = {}): Promise<string[]> {
  const artist = db.prepare('SELECT * FROM artists WHERE id = ?').get(artistId) as ArtistRow | undefined;
  if (!artist || !onlySpotify(artist)) return [];
  const key = `sourcelink:${artistId}`;
  const last = db.prepare('SELECT value FROM adapter_state WHERE key = ?').get(key) as { value: string } | undefined;
  if (!opts.force && last && Date.now() - Number(last.value) < RETRY_MS) return [];

  const titles = (db.prepare(
    `SELECT display_title FROM releases WHERE artist_id = ? AND state != 'discarded'`,
  ).all(artistId) as { display_title: string }[]).map((r) => r.display_title);
  if (!titles.length) return [];

  db.prepare(
    `INSERT INTO adapter_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
  ).run(key, String(Date.now()));

  const linked: string[] = [];
  for (const [source, find] of [['deezer', deezerCandidates], ['itunes', itunesCandidates]] as const) {
    try {
      const id = pickSameArtist(artist.canonical_name, titles, await find(artist.canonical_name));
      if (!id) continue;
      const field = FIELD[source];
      // UNIQUE column: another followed artist may already use this ID.
      if (db.prepare(`SELECT 1 FROM artists WHERE ${field} = ?`).get(id)) continue;
      db.prepare(`UPDATE artists SET ${field} = ?, updated_at = datetime('now') WHERE id = ?`).run(id, artistId);
      console.log(`[links] ${artist.canonical_name}: linked ${source} ${id}`);
      linked.push(source);
    } catch (err) {
      console.warn(`[links] ${artist.canonical_name} (${source}):`, (err as Error).message);
    }
  }
  // A Deezer ID can bring the picture Spotify couldn't give.
  if (linked.length) await refreshArtistImage(artistId, { force: true }).catch(() => false);
  return linked;
}
